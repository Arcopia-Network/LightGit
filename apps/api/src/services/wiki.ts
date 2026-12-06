/**
 * Wiki backed by a separate bare repository (<repo>.wiki.git).
 *
 * Git is the source of truth: every edit is a commit on the wiki's default
 * branch (made with the same worktree-less commit machinery as web edits),
 * and the wiki is cloneable/pushable over HTTP and SSH. The `wiki_pages`
 * table is an index (title, excerpt, last commit) rebuilt from git after
 * every web edit and every push to the wiki.
 *
 * Page files: `<Title-With-Dashes>.md`; `_Sidebar.md` and `_Footer.md` are
 * the special sidebar and footer pages (GitHub/Gitea compatible).
 */
import type { FastifyRequest } from 'fastify';
import type { WikiPage } from '@lightgit/db';
import { AppError } from '@lightgit/shared';
import { GitError, ZERO_SHA, type Repo } from '@lightgit/git-core';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { toEventRepo, type RepoWithOwner } from './repos.js';

const SPECIAL: Record<string, { file: string; title: string }> = {
  _sidebar: { file: '_Sidebar.md', title: '_Sidebar' },
  _footer: { file: '_Footer.md', title: '_Footer' },
};

export function wikiSlug(title: string): string {
  const special = SPECIAL[title.toLowerCase()];
  if (special) return title.toLowerCase();
  return title
    .trim()
    .replace(/[\s/\\]+/g, '-')
    .replace(/[^\p{L}\p{N}._-]+/gu, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200);
}

export function wikiFile(title: string): string {
  const special = SPECIAL[title.toLowerCase()];
  if (special) return special.file;
  const slug = wikiSlug(title);
  if (!slug || slug.startsWith('.')) throw AppError.unprocessable('Invalid page title');
  return `${slug}.md`;
}

function titleFromFile(file: string): string {
  const base = file.replace(/\.(md|markdown)$/i, '');
  const special = Object.values(SPECIAL).find((s) => s.file === file);
  return special ? special.title : base.replace(/-/g, ' ');
}

function excerptOf(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`[\]()!-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export class WikiService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'wiki');
  }

  private async open(repo: RepoWithOwner): Promise<Repo> {
    return this.ctx.services.git.storage.ensureWiki(repo.relPath, this.ctx.config.git.default_branch);
  }

  private async branch(git: Repo): Promise<string> {
    return (await git.headBranch()) ?? this.ctx.config.git.default_branch;
  }

  /** Rebuild the page index from the wiki repository */
  async reindex(repo: RepoWithOwner): Promise<number> {
    const git = await this.open(repo);
    const branch = await this.branch(git);
    const tip = await git.resolve(`refs/heads/${branch}`);
    if (!tip) {
      await this.ctx.prisma.wikiPage.deleteMany({ where: { repoId: repo.id } });
      return 0;
    }
    const files = (await git.listFiles(tip)).filter((f) => /\.(md|markdown)$/i.test(f) && !f.includes('/'));
    const existing = new Map((await this.ctx.prisma.wikiPage.findMany({ where: { repoId: repo.id } })).map((p) => [p.filePath, p]));
    for (const file of files) {
      const entry = await git.entry(tip, file);
      if (!entry) continue;
      const content = (await git.blob(entry.sha)).toString('utf8');
      const [last] = await git.log({ rev: tip, path: file, limit: 1 });
      const title = titleFromFile(file);
      const slug = wikiSlug(title);
      const data = {
        title,
        filePath: file,
        lastCommitSha: last?.sha ?? '',
        excerpt: excerptOf(content),
        isSidebar: file === '_Sidebar.md',
        isFooter: file === '_Footer.md',
      };
      const prev = existing.get(file);
      if (prev) await this.ctx.prisma.wikiPage.update({ where: { id: prev.id }, data });
      else await this.ctx.prisma.wikiPage.upsert({ where: { repoId_slug: { repoId: repo.id, slug } }, create: { repoId: repo.id, slug, ...data }, update: data });
      existing.delete(file);
    }
    for (const stale of existing.values()) await this.ctx.prisma.wikiPage.delete({ where: { id: stale.id } });
    return files.length;
  }

  async list(repo: RepoWithOwner): Promise<WikiPage[]> {
    return this.ctx.prisma.wikiPage.findMany({ where: { repoId: repo.id, isSidebar: false, isFooter: false }, orderBy: { title: 'asc' } });
  }

  /** Page content at the tip or at a given revision */
  async page(repo: RepoWithOwner, slug: string, rev?: string) {
    const git = await this.open(repo);
    const branch = await this.branch(git);
    const meta = await this.ctx.prisma.wikiPage.findUnique({ where: { repoId_slug: { repoId: repo.id, slug } } });
    const file = meta?.filePath ?? (SPECIAL[slug]?.file ?? `${slug}.md`);
    const at = rev ?? `refs/heads/${branch}`;
    const sha = await git.resolve(at).catch(() => null);
    if (!sha) throw AppError.notFound('Wiki page not found');
    const entry = await git.entry(sha, file).catch(() => null);
    if (!entry) throw AppError.notFound('Wiki page not found');
    const content = (await git.blob(entry.sha)).toString('utf8');
    const [last] = await git.log({ rev: sha, path: file, limit: 1 });
    return { slug, title: meta?.title ?? titleFromFile(file), filePath: file, content, sha: entry.sha, commit: last ?? null, revision: rev ?? null };
  }

  async history(repo: RepoWithOwner, slug: string, page = 1, limit = 30) {
    const git = await this.open(repo);
    const meta = await this.ctx.prisma.wikiPage.findUnique({ where: { repoId_slug: { repoId: repo.id, slug } } });
    if (!meta) throw AppError.notFound('Wiki page not found');
    const branch = await this.branch(git);
    // --follow keeps the history across renames
    const out = await git.git.text(
      ['log', '-z', '--follow', `--skip=${(page - 1) * limit}`, `--max-count=${limit}`, '--format=%H%x1f%an%x1f%ae%x1f%at%x1f%s', `refs/heads/${branch}`, '--', meta.filePath],
      { cwd: git.dir },
    );
    return out
      .split('\0')
      .filter(Boolean)
      .map((r) => {
        const [sha = '', name = '', email = '', at = '0', subject = ''] = r.replace(/^\n/, '').split('\x1f');
        return { sha, author: { name, email }, date: new Date(Number(at) * 1000).toISOString(), message: subject };
      });
  }

  /**
   * Create, update or rename a page with one commit. `expectedSha` (blob sha
   * of the version being edited) prevents silently overwriting concurrent edits.
   */
  async save(
    repo: RepoWithOwner,
    input: { slug?: string | undefined; title: string; content: string; message: string; expectedSha?: string | undefined },
    req: FastifyRequest,
  ): Promise<WikiPage> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const git = await this.open(repo);
    const branch = await this.branch(git);
    const parent = await git.resolve(`refs/heads/${branch}`);
    const newFile = wikiFile(input.title);
    let oldFile: string | null = null;
    if (input.slug) {
      const meta = await this.ctx.prisma.wikiPage.findUnique({ where: { repoId_slug: { repoId: repo.id, slug: input.slug } } });
      if (!meta) throw AppError.notFound('Wiki page not found');
      oldFile = meta.filePath;
    }
    if (parent) {
      if (oldFile && input.expectedSha) {
        const cur = await git.entry(parent, oldFile);
        if (cur && cur.sha !== input.expectedSha) throw AppError.conflict('The page was changed by someone else since you started editing');
      }
      if (newFile !== oldFile && (await git.entry(parent, newFile))) throw AppError.conflict(`A page named "${input.title}" already exists`);
    }
    const content = Buffer.from(input.content.endsWith('\n') ? input.content : `${input.content}\n`, 'utf8');
    const changes =
      oldFile && oldFile !== newFile
        ? [{ action: 'move' as const, from: oldFile, path: newFile, content }]
        : [{ action: 'upsert' as const, path: newFile, content }];
    const message = input.message.trim() || `${oldFile ? 'Update' : 'Create'} ${input.title}`;
    try {
      await git.commitChanges({
        branch,
        parent,
        expectedOldSha: parent ?? ZERO_SHA,
        message,
        author: { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` },
        changes,
      });
    } catch (err) {
      if (err instanceof GitError && /nothing to commit/.test(err.message)) throw AppError.unprocessable('No changes to save');
      if (err instanceof GitError) throw AppError.conflict('The wiki was updated concurrently; please retry');
      throw err;
    }
    await this.reindex(repo);
    const slug = wikiSlug(input.title);
    const page = await this.ctx.prisma.wikiPage.findUniqueOrThrow({ where: { repoId_slug: { repoId: repo.id, slug } } });
    await this.ctx.prisma.wikiPage.update({ where: { id: page.id }, data: { lastEditorId: user.id } });
    await this.ctx.prisma.activity.create({
      data: { actorId: user.id, repoId: repo.id, kind: 'wiki_edit', isPrivate: repo.isPrivate, payloadJson: JSON.stringify({ slug, title: page.title, created: !oldFile }) },
    });
    this.ctx.events.publish({ type: 'wiki', action: oldFile ? 'edited' : 'created', repo: toEventRepo(repo), actor: { id: user.id, username: user.username }, slug });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, page: slug, user: user.username, renamed: Boolean(oldFile && oldFile !== newFile) }, `wiki page ${oldFile ? 'updated' : 'created'}`);
    return page;
  }

  async remove(repo: RepoWithOwner, slug: string, req: FastifyRequest): Promise<void> {
    const user = req.user;
    if (!user) throw AppError.unauthorized();
    const meta = await this.ctx.prisma.wikiPage.findUnique({ where: { repoId_slug: { repoId: repo.id, slug } } });
    if (!meta) throw AppError.notFound('Wiki page not found');
    const git = await this.open(repo);
    const branch = await this.branch(git);
    const parent = await git.resolve(`refs/heads/${branch}`);
    if (!parent) throw AppError.notFound('Wiki page not found');
    await git.commitChanges({
      branch,
      parent,
      message: `Delete ${meta.title}`,
      author: { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` },
      changes: [{ action: 'delete', path: meta.filePath }],
    });
    await this.reindex(repo);
    this.ctx.events.publish({ type: 'wiki', action: 'deleted', repo: toEventRepo(repo), actor: { id: user.id, username: user.username }, slug });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, page: slug, user: user.username }, 'wiki page deleted');
  }

  /** Revert a page to a previous revision (new commit, history preserved) */
  async revert(repo: RepoWithOwner, slug: string, rev: string, req: FastifyRequest): Promise<WikiPage> {
    const old = await this.page(repo, slug, rev);
    const current = await this.page(repo, slug).catch(() => null);
    return this.save(repo, { slug, title: old.title, content: old.content, message: `Revert ${old.title} to ${rev.slice(0, 10)}`, expectedSha: current?.sha }, req);
  }
}
