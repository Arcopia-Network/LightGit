/**
 * Search: repositories, issues / pull requests, users and code.
 *
 * Code search uses an index (code_index_entries) of the default branch of
 * every repository, maintained incrementally after each push:
 *   - only changed paths are re-read (diff-tree between the indexed commit
 *     and the new head), deleted paths are removed;
 *   - binary files, vendored/generated paths and files above
 *     MAX_INDEXED_FILE_SIZE are skipped;
 *   - the indexed commit is tracked in RepoTask(kind=index).payloadJson so a
 *     restart resumes incrementally; a full rebuild is available to admins.
 *
 * Queries are case-insensitive substring searches that work identically on
 * SQLite, PostgreSQL and MySQL (content is matched in the database through
 * a lower-cased copy, then line matches are computed in-process). Results are
 * always filtered by repository read permission.
 */
import { createHash } from 'node:crypto';
import type { Repository } from '@lightgit/db';
import { AppError, detectLanguage, safeJsonParse, type AuthSubject } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import type { RepoWithOwner } from './repos.js';

const MAX_INDEXED_FILE_SIZE = 512 * 1024;
/** Characters of a file kept in the index */
const MAX_INDEXED_CHARS = 256 * 1024;
const SKIP_PATH = /(^|\/)(node_modules|vendor|dist|build|\.git|\.next|target|__pycache__)\/|\.(min\.js|min\.css|map|lock|png|jpe?g|gif|ico|webp|pdf|zip|gz|tgz|jar|exe|dll|so|dylib|woff2?|ttf|eot|mp[34]|mov|avi)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i;

export interface CodeHit {
  repo: { id: string; owner: string; name: string; fullName: string; isPrivate: boolean };
  path: string;
  language: string;
  blobSha: string;
  matches: Array<{ line: number; text: string }>;
  totalMatches: number;
}

export class SearchService {
  private readonly logger: AppLogger;
  /** Per-repo serialisation of indexing work */
  private readonly running = new Map<string, Promise<void>>();
  private readonly pending = new Set<string>();

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'search');
  }

  get codeIndexEnabled(): boolean {
    return this.ctx.config.git.enable_code_index;
  }

  static pathHash(ref: string, filePath: string): string {
    return createHash('sha1').update(`${ref}\0${filePath}`).digest('hex');
  }

  /* ------------------------------ indexing ------------------------------- */

  /** Queue an (incremental) index update; coalesces concurrent requests */
  schedule(repoId: string, opts: { full?: boolean } = {}): Promise<void> {
    if (!this.codeIndexEnabled) return Promise.resolve();
    const current = this.running.get(repoId);
    if (current) {
      this.pending.add(repoId);
      return current;
    }
    const p = (async () => {
      try {
        await this.indexRepo(repoId, opts.full ?? false);
        while (this.pending.delete(repoId)) await this.indexRepo(repoId, false);
      } catch (err) {
        this.logger.error({ err, repoId }, 'code indexing failed');
      } finally {
        this.running.delete(repoId);
      }
    })();
    this.running.set(repoId, p);
    return p;
  }

  private async indexTask(repoId: string) {
    const task = await this.ctx.prisma.repoTask.findFirst({ where: { repoId, kind: 'index' }, orderBy: { createdAt: 'desc' } });
    return task;
  }

  /** Status of the code index of one repository */
  async status(repoId: string) {
    const task = await this.indexTask(repoId);
    const files = await this.ctx.prisma.codeIndexEntry.count({ where: { repoId } });
    const payload = safeJsonParse<{ sha?: string; ref?: string }>(task?.payloadJson ?? '{}', {});
    return { enabled: this.codeIndexEnabled, status: task?.status ?? 'never', indexedSha: payload.sha ?? null, ref: payload.ref ?? null, files, updatedAt: task?.finishedAt?.toISOString() ?? null, message: task?.message ?? '' };
  }

  async indexRepo(repoId: string, full: boolean): Promise<void> {
    const repo = await this.ctx.prisma.repository.findUnique({ where: { id: repoId }, include: { owner: true } });
    if (!repo || repo.deletedAt) return;
    const git = this.ctx.services.git.open(repo);
    const ref = repo.defaultBranch;
    const head = repo.isEmpty ? null : await git.resolve(`refs/heads/${ref}`);
    let task = await this.indexTask(repoId);
    const prev = safeJsonParse<{ sha?: string; ref?: string }>(task?.payloadJson ?? '{}', {});
    if (!head) {
      const removed = await this.ctx.prisma.codeIndexEntry.deleteMany({ where: { repoId } });
      if (removed.count) this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, removed: removed.count }, 'code index cleared (no default branch)');
      return;
    }
    if (!full && prev.sha === head && prev.ref === ref) return;
    const started = Date.now();
    if (!task) task = await this.ctx.prisma.repoTask.create({ data: { repoId, kind: 'index', status: 'running', startedAt: new Date() } });
    else await this.ctx.prisma.repoTask.update({ where: { id: task.id }, data: { status: 'running', startedAt: new Date(), message: '' } });

    try {
      let upserts: Array<{ path: string; sha: string; size: number }> = [];
      let deletes: string[] = [];
      const incremental = !full && prev.sha && prev.ref === ref && (await git.resolve(prev.sha).catch(() => null));
      if (incremental) {
        const changes = await git.changedPaths(prev.sha as string, head);
        deletes = changes.filter((c) => c.status === 'D').map((c) => c.path);
        const changed = new Set(changes.filter((c) => c.status !== 'D').map((c) => c.path));
        if (changed.size) {
          const blobs = await git.listBlobs(head);
          upserts = blobs.filter((b) => changed.has(b.path));
        }
      } else {
        await this.ctx.prisma.codeIndexEntry.deleteMany({ where: { repoId } });
        upserts = await git.listBlobs(head);
      }
      upserts = upserts.filter((b) => !SKIP_PATH.test(b.path));
      const skippedLarge = upserts.filter((b) => b.size > MAX_INDEXED_FILE_SIZE).map((b) => b.path);
      upserts = upserts.filter((b) => b.size <= MAX_INDEXED_FILE_SIZE);
      // Oversized files that were indexed before must go too
      deletes.push(...skippedLarge);

      let indexed = 0;
      let binary = 0;
      for (let i = 0; i < upserts.length; i += 200) {
        const chunk = upserts.slice(i, i + 200);
        const contents = await git.readBlobs([...new Set(chunk.map((c) => c.sha))], MAX_INDEXED_FILE_SIZE);
        for (const f of chunk) {
          const blob = contents.get(f.sha);
          const hash = SearchService.pathHash(ref, f.path);
          const buf = blob?.content;
          if (!buf || buf.subarray(0, 8000).includes(0)) {
            binary += 1;
            await this.ctx.prisma.codeIndexEntry.deleteMany({ where: { repoId, pathHash: hash } });
            continue;
          }
          const text = buf.toString('utf8').slice(0, MAX_INDEXED_CHARS);
          const data = { ref, filePath: f.path, language: detectLanguage(f.path), content: text, blobSha: f.sha, size: BigInt(f.size) };
          await this.ctx.prisma.codeIndexEntry.upsert({
            where: { repoId_pathHash: { repoId, pathHash: hash } },
            create: { repoId, pathHash: hash, ...data },
            update: data,
          });
          indexed += 1;
        }
      }
      if (deletes.length) {
        for (let i = 0; i < deletes.length; i += 500) {
          await this.ctx.prisma.codeIndexEntry.deleteMany({ where: { repoId, pathHash: { in: deletes.slice(i, i + 500).map((p) => SearchService.pathHash(ref, p)) } } });
        }
      }
      // Entries of a previous default branch are stale
      await this.ctx.prisma.codeIndexEntry.deleteMany({ where: { repoId, ref: { not: ref } } });
      const files = await this.ctx.prisma.codeIndexEntry.count({ where: { repoId } });
      await this.ctx.prisma.repoTask.update({
        where: { id: task.id },
        data: { status: 'success', progress: 100, finishedAt: new Date(), payloadJson: JSON.stringify({ sha: head, ref }), message: `${files} files indexed` },
      });
      this.logger.info(
        { repo: `${repo.owner.username}/${repo.name}`, mode: incremental ? 'incremental' : 'full', sha: head.slice(0, 10), indexed, deleted: deletes.length, binary, files, durationMs: Date.now() - started },
        `code index of ${repo.owner.username}/${repo.name} updated (${incremental ? 'incremental' : 'full'})`,
      );
    } catch (err) {
      await this.ctx.prisma.repoTask.update({ where: { id: task.id }, data: { status: 'failed', finishedAt: new Date(), message: (err as Error).message.slice(0, 2000) } });
      throw err;
    }
  }

  /** Index every repository whose index is missing or behind (cron + startup) */
  async reconcile(): Promise<string> {
    if (!this.codeIndexEnabled || !this.ctx.db) return 'code index disabled';
    const repos = await this.ctx.prisma.repository.findMany({ where: { deletedAt: null, isEmpty: false }, select: { id: true } });
    let n = 0;
    for (const r of repos) {
      const before = await this.indexTask(r.id);
      await this.schedule(r.id);
      const after = await this.indexTask(r.id);
      if (after?.finishedAt?.getTime() !== before?.finishedAt?.getTime()) n += 1;
    }
    return `${n}/${repos.length} repositories (re)indexed`;
  }

  /* ------------------------------- queries ------------------------------- */

  /** Repository ids readable by the subject, optionally narrowed */
  private async readableRepoIds(subject: AuthSubject, narrow: { repoId?: string; ownerId?: string } = {}): Promise<string[]> {
    const visible = await this.ctx.services.perms.visibleRepoWhere(subject);
    const rows = await this.ctx.prisma.repository.findMany({
      where: { AND: [visible, ...(narrow.repoId ? [{ id: narrow.repoId }] : []), ...(narrow.ownerId ? [{ ownerId: narrow.ownerId }] : [])] },
      select: { id: true, enabledUnits: true },
    });
    // Code search additionally requires the code unit
    return rows.filter((r) => r.enabledUnits.split(',').includes('code')).map((r) => r.id);
  }

  async searchCode(
    subject: AuthSubject,
    input: { q: string; repo?: Repository | null; ownerId?: string; language?: string; path?: string; page: number; limit: number },
  ): Promise<{ total: number; hits: CodeHit[]; languages: Array<{ language: string; count: number }> }> {
    if (!this.codeIndexEnabled) throw AppError.unprocessable('Code search is disabled on this instance');
    const q = input.q.trim();
    if (q.length < 2) throw AppError.unprocessable('Search terms must be at least 2 characters');
    let repoIds: string[];
    if (input.repo) {
      const perm = await this.ctx.services.perms.repoPermission(subject, input.repo);
      if (perm.units.code === 'none') throw AppError.notFound('Repository not found');
      repoIds = [input.repo.id];
    } else {
      repoIds = await this.readableRepoIds(subject, input.ownerId ? { ownerId: input.ownerId } : {});
    }
    if (repoIds.length === 0) return { total: 0, hits: [], languages: [] };
    // Case-insensitive matching: SQLite LIKE is ASCII-case-insensitive, MySQL's
    // default collations are case-insensitive, PostgreSQL needs mode: insensitive
    const insensitive = this.ctx.db?.type === 'postgres' ? ({ mode: 'insensitive' } as const) : {};
    const where = {
      repoId: { in: repoIds },
      content: { contains: q, ...insensitive },
      ...(input.language ? { language: input.language } : {}),
      ...(input.path ? { filePath: { contains: input.path, ...insensitive } } : {}),
    };
    const [total, rows, langs] = await Promise.all([
      this.ctx.prisma.codeIndexEntry.count({ where }),
      this.ctx.prisma.codeIndexEntry.findMany({
        where,
        include: { repo: { include: { owner: true } } },
        orderBy: [{ repoId: 'asc' }, { filePath: 'asc' }],
        skip: (input.page - 1) * input.limit,
        take: input.limit,
      }),
      this.ctx.prisma.codeIndexEntry.groupBy({ by: ['language'], where: { ...where, language: undefined }, _count: { _all: true } }),
    ]);
    const needle = q.toLowerCase();
    const hits: CodeHit[] = rows.map((r) => {
      const lines = r.content.split('\n');
      const matches: Array<{ line: number; text: string }> = [];
      let totalMatches = 0;
      lines.forEach((l, i) => {
        if (l.toLowerCase().includes(needle)) {
          totalMatches += 1;
          if (matches.length < 5) matches.push({ line: i + 1, text: l.length > 400 ? `${l.slice(0, 400)}…` : l });
        }
      });
      // Path-only matches (content found in a different case form) still show the first line
      return {
        repo: { id: r.repo.id, owner: r.repo.owner.username, name: r.repo.name, fullName: `${r.repo.owner.username}/${r.repo.name}`, isPrivate: r.repo.isPrivate },
        path: r.filePath,
        language: r.language,
        blobSha: r.blobSha,
        matches,
        totalMatches,
      };
    });
    return {
      total,
      hits,
      languages: langs.map((l) => ({ language: l.language, count: l._count._all })).sort((a, b) => b.count - a.count),
    };
  }

  async searchIssues(subject: AuthSubject, input: { q: string; type?: 'issue' | 'pull'; state?: 'open' | 'closed' | 'all'; page: number; limit: number }) {
    const visible = await this.ctx.services.perms.visibleRepoWhere(subject);
    const repos = await this.ctx.prisma.repository.findMany({ where: visible, select: { id: true, enabledUnits: true } });
    const unitOk = (units: string, unit: string) => units.split(',').includes(unit);
    const issueRepos = repos.filter((r) => unitOk(r.enabledUnits, 'issues')).map((r) => r.id);
    const pullRepos = repos.filter((r) => unitOk(r.enabledUnits, 'pulls')).map((r) => r.id);
    const insensitive = this.ctx.db?.type === 'postgres' ? ({ mode: 'insensitive' } as const) : {};
    const text = input.q.trim();
    const where = {
      deletedAt: null,
      OR: [
        ...(input.type !== 'pull' ? [{ isPull: false, repoId: { in: issueRepos } }] : []),
        ...(input.type !== 'issue' ? [{ isPull: true, repoId: { in: pullRepos } }] : []),
      ],
      ...(input.state && input.state !== 'all' ? { state: input.state } : {}),
      AND: text ? [{ OR: [{ title: { contains: text, ...insensitive } }, { bodyMarkdown: { contains: text, ...insensitive } }] }] : [],
    };
    const [total, rows] = await Promise.all([
      this.ctx.prisma.issue.count({ where }),
      this.ctx.prisma.issue.findMany({ where, include: { repo: { include: { owner: true } }, poster: true }, orderBy: { updatedAt: 'desc' }, skip: (input.page - 1) * input.limit, take: input.limit }),
    ]);
    return { total, rows };
  }

  async searchRepos(subject: AuthSubject, input: { q: string; page: number; limit: number }) {
    const visible = await this.ctx.services.perms.visibleRepoWhere(subject);
    const insensitive = this.ctx.db?.type === 'postgres' ? ({ mode: 'insensitive' } as const) : {};
    const q = input.q.trim();
    const where = {
      AND: [visible, ...(q ? [{ OR: [{ nameLower: { contains: q.toLowerCase() } }, { description: { contains: q, ...insensitive } }, { topics: { contains: q.toLowerCase() } }] }] : [])],
    };
    const [total, rows] = await Promise.all([
      this.ctx.prisma.repository.count({ where }),
      this.ctx.prisma.repository.findMany({ where, include: { owner: true }, orderBy: [{ numStars: 'desc' }, { updatedAt: 'desc' }], skip: (input.page - 1) * input.limit, take: input.limit }),
    ]);
    return { total, rows: rows as RepoWithOwner[] };
  }

  async searchUsers(subject: AuthSubject, input: { q: string; type?: 'user' | 'org'; page: number; limit: number }) {
    const insensitive = this.ctx.db?.type === 'postgres' ? ({ mode: 'insensitive' } as const) : {};
    const q = input.q.trim();
    const where = {
      deletedAt: null,
      isActive: true,
      ...(input.type ? { type: input.type } : {}),
      visibility: subject.kind === 'anonymous' ? 'public' : { not: 'private' },
      ...(q ? { OR: [{ usernameLower: { contains: q.toLowerCase() } }, { fullName: { contains: q, ...insensitive } }] } : {}),
    };
    const [total, rows] = await Promise.all([
      this.ctx.prisma.user.count({ where }),
      this.ctx.prisma.user.findMany({ where, orderBy: { usernameLower: 'asc' }, skip: (input.page - 1) * input.limit, take: input.limit }),
    ]);
    return { total, rows };
  }
}
