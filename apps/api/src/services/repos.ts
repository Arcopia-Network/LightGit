/**
 * Repository service: keeps the database and the bare repositories on disk in
 * sync for every lifecycle operation, and records audit/activity/events.
 */
import type { FastifyRequest } from 'fastify';
import type { Repository, User } from '@lightgit/db';
import {
  AppError,
  AUDIT_ACTIONS,
  DEFAULT_REPO_UNITS,
  type EventRepo,
  isValidBranchName,
  parseCsv,
  subjectUserId,
  toCsv,
  validateName,
} from '@lightgit/shared';
import {
  GITIGNORE_TEMPLATES,
  GitError,
  LICENSE_TEMPLATES,
  RepoStorage,
  ZERO_SHA,
  renderLicense,
  renderReadme,
  type FileChange,
} from '@lightgit/git-core';
import { parseDuration } from '@lightgit/config';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { assertOutboundHost } from '../lib/outbound.js';
import type { PushContext } from './git.js';

export type RepoWithOwner = Repository & { owner: User };

export interface CreateRepoOptions {
  owner: User;
  name: string;
  description?: string;
  isPrivate?: boolean;
  autoInit?: boolean;
  readme?: boolean;
  gitignore?: string | undefined;
  license?: string | undefined;
  defaultBranch?: string | undefined;
  isTemplate?: boolean;
}

export function toEventRepo(repo: RepoWithOwner): EventRepo {
  return {
    id: repo.id,
    ownerId: repo.ownerId,
    ownerName: repo.owner.username,
    name: repo.name,
    fullName: `${repo.owner.username}/${repo.name}`,
    isPrivate: repo.isPrivate,
  };
}

export class RepoService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'repo');
  }

  private get git() {
    return this.ctx.services.git;
  }

  /* ------------------------------ lookups ------------------------------ */

  async find(ownerName: string, repoName: string): Promise<RepoWithOwner | null> {
    const owner = await this.ctx.prisma.user.findUnique({ where: { usernameLower: ownerName.toLowerCase() } });
    if (!owner || owner.deletedAt) return null;
    const name = repoName.replace(/\.git$/i, '');
    const repo = await this.ctx.prisma.repository.findUnique({
      where: { ownerId_nameLower: { ownerId: owner.id, nameLower: name.toLowerCase() } },
    });
    if (!repo || repo.deletedAt) return null;
    return { ...repo, owner };
  }

  async get(ownerName: string, repoName: string): Promise<RepoWithOwner> {
    const repo = await this.find(ownerName, repoName);
    if (!repo) throw AppError.notFound('Repository not found');
    return repo;
  }

  async byId(id: string): Promise<RepoWithOwner> {
    const repo = await this.ctx.prisma.repository.findUnique({ where: { id }, include: { owner: true } });
    if (!repo || repo.deletedAt) throw AppError.notFound('Repository not found');
    return repo;
  }

  /* ------------------------------ validation --------------------------- */

  private async assertNameFree(ownerId: string, name: string): Promise<void> {
    const err = validateName(name, 'repo');
    if (err) throw AppError.unprocessable(err);
    const exists = await this.ctx.prisma.repository.findUnique({
      where: { ownerId_nameLower: { ownerId, nameLower: name.toLowerCase() } },
      select: { id: true },
    });
    if (exists) throw AppError.conflict('A repository with this name already exists');
  }

  private async assertQuota(owner: User, req: FastifyRequest | null): Promise<void> {
    const max = this.ctx.config.repository.max_repos_per_user;
    if (max <= 0 || owner.type !== 'user' || req?.user?.isAdmin) return;
    const count = await this.ctx.prisma.repository.count({ where: { ownerId: owner.id, deletedAt: null } });
    if (count >= max) throw AppError.forbidden(`Repository limit reached (${max})`);
  }

  private resolveVisibility(requestedPrivate: boolean | undefined, req: FastifyRequest | null): boolean {
    const isPrivate = requestedPrivate ?? this.ctx.config.repository.default_visibility === 'private';
    if (!isPrivate && !this.ctx.config.repository.allow_public_repos && !req?.user?.isAdmin) {
      throw AppError.forbidden('Creating public repositories is disabled on this site');
    }
    return isPrivate;
  }

  /* ------------------------------- create ------------------------------- */

  private async insertRecord(
    owner: User,
    data: {
      name: string;
      description: string;
      isPrivate: boolean;
      defaultBranch: string;
      isTemplate?: boolean;
      isFork?: boolean;
      forkFromId?: string | null;
      templateFromId?: string | null;
      isMirror?: boolean;
      enabledUnits?: string;
      website?: string;
      topics?: string;
    },
  ): Promise<RepoWithOwner> {
    const relPath = RepoStorage.relPath(owner.username, data.name);
    const [repo] = await this.ctx.prisma.$transaction([
      this.ctx.prisma.repository.create({
        data: {
          ownerId: owner.id,
          ownerName: owner.username,
          name: data.name,
          nameLower: data.name.toLowerCase(),
          description: data.description,
          isPrivate: data.isPrivate,
          isTemplate: data.isTemplate ?? false,
          isFork: data.isFork ?? false,
          forkFromId: data.forkFromId ?? null,
          templateFromId: data.templateFromId ?? null,
          isMirror: data.isMirror ?? false,
          defaultBranch: data.defaultBranch,
          relPath,
          enabledUnits: data.enabledUnits ?? toCsv(this.ctx.config.repository.default_units),
          website: data.website ?? '',
          topics: data.topics ?? '',
        },
      }),
      this.ctx.prisma.user.update({ where: { id: owner.id }, data: { numRepos: { increment: 1 } } }),
    ]);
    return { ...repo, owner };
  }

  /** Remove a half-created repository after a failure */
  private async rollbackCreate(repo: RepoWithOwner): Promise<void> {
    await this.git.storage.remove(repo.relPath).catch((err) => this.logger.error({ err, repo: repo.relPath }, 'rollback: failed to remove repository from disk'));
    await this.ctx.prisma
      .$transaction([
        this.ctx.prisma.repository.delete({ where: { id: repo.id } }),
        this.ctx.prisma.user.update({ where: { id: repo.ownerId }, data: { numRepos: { decrement: 1 } } }),
      ])
      .catch((err) => this.logger.error({ err, repoId: repo.id }, 'rollback: failed to delete repository record'));
  }

  private webIdentity(user: User): { name: string; email: string } {
    return { name: user.fullName || user.username, email: user.email ?? `${user.username}@users.noreply.lightgit` };
  }

  pushContext(repo: Repository, req: FastifyRequest | null, protocol: PushContext['protocol'] = 'web'): PushContext {
    return {
      repoId: repo.id,
      userId: req?.user?.id ?? null,
      username: req?.user?.username ?? 'lightgit',
      deployKeyId: null,
      protocol,
      ip: req?.ip ?? '127.0.0.1',
    };
  }

  async create(opts: CreateRepoOptions, req: FastifyRequest | null): Promise<RepoWithOwner> {
    await this.assertNameFree(opts.owner.id, opts.name);
    await this.assertQuota(opts.owner, req);
    const isPrivate = this.resolveVisibility(opts.isPrivate, req);
    const defaultBranch = opts.defaultBranch?.trim() || this.ctx.config.git.default_branch;
    if (!isValidBranchName(defaultBranch)) throw AppError.unprocessable('Invalid default branch name');
    if (opts.gitignore && !GITIGNORE_TEMPLATES[opts.gitignore]) throw AppError.unprocessable(`Unknown .gitignore template: ${opts.gitignore}`);
    if (opts.license && !LICENSE_TEMPLATES[opts.license]) throw AppError.unprocessable(`Unknown license: ${opts.license}`);

    const repo = await this.insertRecord(opts.owner, {
      name: opts.name,
      description: opts.description ?? '',
      isPrivate,
      defaultBranch,
      isTemplate: opts.isTemplate ?? false,
    });

    try {
      const git = await this.git.storage.init(repo.relPath, defaultBranch);
      const changes: FileChange[] = [];
      if (opts.autoInit || opts.gitignore || opts.license) {
        if (opts.readme !== false) {
          changes.push({ action: 'upsert', path: 'README.md', content: Buffer.from(renderReadme(opts.name, opts.description ?? '')) });
        }
        if (opts.gitignore) {
          changes.push({ action: 'upsert', path: '.gitignore', content: Buffer.from(GITIGNORE_TEMPLATES[opts.gitignore] as string) });
        }
        if (opts.license) {
          const holder = opts.owner.fullName || opts.owner.username;
          changes.push({ action: 'upsert', path: 'LICENSE', content: Buffer.from(renderLicense(opts.license, holder) as string) });
        }
      }
      if (changes.length > 0) {
        const committer = req?.user ?? opts.owner;
        await git.commitChanges({
          branch: defaultBranch,
          parent: null,
          message: 'Initial commit',
          author: this.webIdentity(committer),
          changes,
          // Initial commit is created by LightGit itself: no hook round-trip needed
        });
        await this.ctx.prisma.repository.update({
          where: { id: repo.id },
          data: { isEmpty: false, numCommits: 1, lastPushedAt: new Date(), sizeBytes: BigInt(await git.sizeBytes()) },
        });
      }
    } catch (err) {
      this.logger.error({ err, repo: `${opts.owner.username}/${opts.name}` }, 'failed to initialise repository on disk');
      await this.rollbackCreate(repo);
      throw err instanceof GitError ? AppError.git(err.message) : err;
    }

    await this.afterCreate(repo, req, 'create', { autoInit: Boolean(opts.autoInit), license: opts.license, gitignore: opts.gitignore });
    return this.byId(repo.id);
  }

  private async afterCreate(repo: RepoWithOwner, req: FastifyRequest | null, kind: string, detail: Record<string, unknown>): Promise<void> {
    const actorId = req ? subjectUserId(req.auth) : null;
    // Creator watches the repository by default
    if (actorId) {
      await this.ctx.prisma.watch
        .upsert({
          where: { userId_repoId: { userId: actorId, repoId: repo.id } },
          create: { userId: actorId, repoId: repo.id, mode: 'watching' },
          update: {},
        })
        .then(() => this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { numWatches: { increment: 1 } } }));
    }
    await this.ctx.prisma.activity.create({
      data: { actorId, repoId: repo.id, kind: kind === 'fork' ? 'fork' : 'create_repo', isPrivate: repo.isPrivate, payloadJson: JSON.stringify(detail) },
    });
    if (req) {
      await this.ctx.services.audit.fromRequest(req, {
        action: kind === 'fork' ? AUDIT_ACTIONS.repoFork : AUDIT_ACTIONS.repoCreate,
        targetType: 'repo',
        targetId: repo.id,
        targetName: `${repo.owner.username}/${repo.name}`,
        detail: { kind, private: repo.isPrivate, ...detail },
      });
    }
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, kind, private: repo.isPrivate }, `repository ${repo.owner.username}/${repo.name} created (${kind})`);
    this.ctx.events.publish({ type: 'repository.created', repo: toEventRepo(repo), actor: { id: actorId, username: req?.user?.username ?? 'system' } });
  }

  /* -------------------------------- fork -------------------------------- */

  async fork(source: RepoWithOwner, owner: User, name: string | undefined, req: FastifyRequest): Promise<RepoWithOwner> {
    if (!this.ctx.config.repository.allow_fork) throw AppError.forbidden('Forking is disabled on this site');
    if (source.isEmpty) throw AppError.unprocessable('Cannot fork an empty repository');
    const targetName = name ?? source.name;
    if (source.ownerId === owner.id) throw AppError.unprocessable('Cannot fork a repository into its own owner');
    // One fork per owner of the same base network
    const rootId = source.forkFromId ?? source.id;
    const existing = await this.ctx.prisma.repository.findFirst({
      where: { ownerId: owner.id, deletedAt: null, OR: [{ forkFromId: rootId }, { forkFromId: source.id }, { id: rootId }] },
      select: { name: true },
    });
    if (existing) throw AppError.conflict(`${owner.username} already has a fork of this repository: ${existing.name}`);
    await this.assertNameFree(owner.id, targetName);
    await this.assertQuota(owner, req);

    const repo = await this.insertRecord(owner, {
      name: targetName,
      description: source.description,
      isPrivate: source.isPrivate,
      defaultBranch: source.defaultBranch,
      isFork: true,
      forkFromId: source.id,
      enabledUnits: source.enabledUnits,
      website: source.website,
      topics: source.topics,
    });
    try {
      const git = await this.git.storage.cloneLocal(source.relPath, repo.relPath, { defaultBranch: source.defaultBranch });
      await this.ctx.prisma.repository.update({
        where: { id: repo.id },
        data: {
          isEmpty: await git.isEmpty(),
          numCommits: source.numCommits,
          sizeBytes: BigInt(await git.sizeBytes()),
          lastPushedAt: source.lastPushedAt,
        },
      });
    } catch (err) {
      this.logger.error({ err, source: source.relPath }, 'fork failed');
      await this.rollbackCreate(repo);
      throw err instanceof GitError ? AppError.git(err.message) : err;
    }
    await this.ctx.prisma.repository.update({ where: { id: source.id }, data: { numForks: { increment: 1 } } });
    // LFS objects are shared on disk; the fork needs its own access rows
    const lfsObjects = await this.ctx.services.lfs.copyToFork(source.id, repo.id);
    if (lfsObjects > 0) this.logger.debug({ fork: repo.relPath, lfsObjects }, 'LFS objects linked to fork');
    await this.afterCreate(repo, req, 'fork', { from: `${source.owner.username}/${source.name}` });
    this.ctx.events.publish({
      type: 'fork',
      repo: toEventRepo(source),
      actor: { id: req.user?.id ?? null, username: req.user?.username ?? '' },
      forkRepo: toEventRepo(repo),
    });
    return this.byId(repo.id);
  }

  /* ------------------------------- template ----------------------------- */

  async generateFromTemplate(
    template: RepoWithOwner,
    owner: User,
    input: { name: string; description?: string | undefined; isPrivate?: boolean | undefined; includeAllBranches?: boolean | undefined },
    req: FastifyRequest,
  ): Promise<RepoWithOwner> {
    if (!this.ctx.config.repository.allow_template) throw AppError.forbidden('Template repositories are disabled on this site');
    if (!template.isTemplate) throw AppError.unprocessable('Repository is not a template');
    await this.assertNameFree(owner.id, input.name);
    await this.assertQuota(owner, req);
    const isPrivate = this.resolveVisibility(input.isPrivate, req);
    const repo = await this.insertRecord(owner, {
      name: input.name,
      description: input.description ?? template.description,
      isPrivate,
      defaultBranch: template.defaultBranch,
      templateFromId: template.id,
      enabledUnits: template.enabledUnits,
    });
    try {
      const target = await this.git.storage.init(repo.relPath, template.defaultBranch);
      if (!template.isEmpty) {
        const src = this.git.open(template);
        const branches = input.includeAllBranches ? (await src.listRefs('refs/heads/')).map((r) => r.name) : [template.defaultBranch];
        const actor = req.user ?? owner;
        for (const branch of branches) {
          const tip = await src.resolve(branch);
          if (!tip) continue;
          // Fresh history: one commit per branch containing the template's tree
          const files = await src.listFiles(tip);
          const changes: FileChange[] = [];
          for (const f of files) {
            const entry = await src.entry(tip, f);
            if (!entry || entry.type === 'submodule') continue;
            changes.push({ action: 'upsert', path: f, content: await src.blob(entry.sha), executable: entry.mode === '100755' });
          }
          if (changes.length === 0) continue;
          await target.commitChanges({
            branch,
            parent: null,
            expectedOldSha: ZERO_SHA,
            message: `Initial commit from template ${template.owner.username}/${template.name}`,
            author: this.webIdentity(actor),
            changes,
          });
        }
        await this.ctx.prisma.repository.update({
          where: { id: repo.id },
          data: { isEmpty: await target.isEmpty(), numCommits: branches.length > 0 ? 1 : 0, sizeBytes: BigInt(await target.sizeBytes()), lastPushedAt: new Date() },
        });
      }
    } catch (err) {
      this.logger.error({ err, template: template.relPath }, 'template generation failed');
      await this.rollbackCreate(repo);
      throw err instanceof GitError ? AppError.git(err.message) : err;
    }
    await this.afterCreate(repo, req, 'template', { template: `${template.owner.username}/${template.name}` });
    return this.byId(repo.id);
  }

  /* ---------------------------- migrate / mirror ------------------------ */

  /**
   * Validate a migration / mirror source URL: allowed scheme, no option
   * injection into ssh, and (unless allow-listed) no private destination.
   */
  async assertMigrationUrl(url: string): Promise<void> {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw AppError.unprocessable('Invalid clone URL');
    }
    const scheme = u.protocol.replace(/:$/, '');
    if (!['http', 'https', 'git', 'ssh'].includes(scheme) || !(this.ctx.config.repository.mirror_allowed_schemes as string[]).includes(scheme)) {
      throw AppError.unprocessable(`Clone URL scheme "${scheme}" is not allowed`);
    }
    if (!u.hostname) throw AppError.unprocessable('Clone URL must include a host');
    // "-oProxyCommand=..." style hosts/users would be parsed as ssh options
    if (u.hostname.startsWith('-') || decodeURIComponent(u.username).startsWith('-') || /[\s\0]/.test(url)) {
      throw AppError.unprocessable('Invalid clone URL');
    }
    await assertOutboundHost(u.hostname, {
      blockPrivate: this.ctx.config.webhook.block_private_address,
      allowedHosts: this.ctx.config.webhook.allowed_hosts,
      blockedHosts: this.ctx.config.webhook.blocked_hosts,
    }, 'Clone URL');
  }

  async migrate(
    owner: User,
    input: {
      cloneUrl: string;
      name: string;
      description: string;
      isPrivate: boolean;
      isMirror: boolean;
      mirrorInterval?: string | undefined;
      authUsername?: string | undefined;
      authPassword?: string | undefined;
      syncWiki: boolean;
      syncLfs: boolean;
    },
    req: FastifyRequest,
  ): Promise<RepoWithOwner> {
    if (input.isMirror && !this.ctx.config.repository.allow_mirror) throw AppError.forbidden('Mirrors are disabled on this site');
    await this.assertMigrationUrl(input.cloneUrl);
    await this.assertNameFree(owner.id, input.name);
    await this.assertQuota(owner, req);
    const isPrivate = this.resolveVisibility(input.isPrivate, req);
    // Credentials embedded in the URL are moved to the (encrypted) auth fields
    const { url: cleanUrl, username: urlUser, password: urlPass } = splitUrlCredentials(input.cloneUrl);
    input = { ...input, cloneUrl: cleanUrl, authUsername: input.authUsername || urlUser, authPassword: input.authPassword || urlPass };
    const auth = input.authUsername || input.authPassword ? { username: input.authUsername ?? '', password: input.authPassword ?? '' } : undefined;

    let intervalMs = this.ctx.config.repository.mirror_default_interval;
    if (input.mirrorInterval) {
      try {
        intervalMs = parseDuration(input.mirrorInterval);
      } catch (err) {
        throw AppError.unprocessable((err as Error).message);
      }
      if (intervalMs > 0 && intervalMs < 10 * 60_000) throw AppError.unprocessable('Mirror interval must be at least 10m (or 0 to disable)');
    }

    const repo = await this.insertRecord(owner, {
      name: input.name,
      description: input.description,
      isPrivate,
      defaultBranch: this.ctx.config.git.default_branch,
      isMirror: input.isMirror,
    });
    const task = await this.ctx.prisma.repoTask.create({
      data: { repoId: repo.id, kind: 'migrate', status: 'running', startedAt: new Date(), payloadJson: JSON.stringify({ url: redactUrl(input.cloneUrl), mirror: input.isMirror }) },
    });
    const started = Date.now();
    this.logger.info({ repo: `${owner.username}/${input.name}`, url: redactUrl(input.cloneUrl), mirror: input.isMirror }, 'migration started');

    try {
      const git = await this.git.storage.cloneRemote(input.cloneUrl, repo.relPath, { mirror: input.isMirror, auth });
      const head = (await git.headBranch()) ?? this.ctx.config.git.default_branch;
      const empty = await git.isEmpty();
      await this.ctx.prisma.repository.update({
        where: { id: repo.id },
        data: {
          defaultBranch: head,
          isEmpty: empty,
          numCommits: empty ? 0 : await git.countCommits(head).catch(() => 0),
          sizeBytes: BigInt(await git.sizeBytes()),
          lastPushedAt: new Date(),
        },
      });
      if (input.syncWiki) {
        await this.git.storage
          .cloneRemote(input.cloneUrl.replace(/(\.git)?$/, '.wiki.git'), repo.relPath.replace(/\.git$/, '.wiki.git'), { mirror: false, auth })
          .then(() => this.logger.info({ repo: repo.relPath }, 'wiki migrated'))
          .catch((err) => this.logger.warn({ err: (err as Error).message, repo: repo.relPath }, 'wiki migration skipped'));
      }
      if (input.isMirror) {
        await this.ctx.prisma.mirrorConfig.create({
          data: {
            repoId: repo.id,
            remoteUrl: input.cloneUrl,
            authUsername: auth?.username ?? '',
            authSecretEnc: auth?.password ? this.ctx.secrets.encrypt(auth.password) : '',
            interval: intervalMs,
            enabled: intervalMs > 0,
            lastSyncAt: new Date(),
            nextSyncAt: intervalMs > 0 ? new Date(Date.now() + intervalMs) : null,
            syncLfs: input.syncLfs,
            syncWiki: input.syncWiki,
          },
        });
      }
      await this.ctx.prisma.repoTask.update({ where: { id: task.id }, data: { status: 'success', progress: 100, finishedAt: new Date() } });
      this.logger.info({ repo: `${owner.username}/${input.name}`, durationMs: Date.now() - started }, 'migration finished');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error({ repo: `${owner.username}/${input.name}`, error: message }, 'migration failed');
      await this.ctx.prisma.repoTask.update({ where: { id: task.id }, data: { status: 'failed', message: message.slice(0, 2000), finishedAt: new Date() } }).catch(() => undefined);
      await this.rollbackCreate(repo);
      throw AppError.unprocessable(`Migration failed: ${message}`);
    }
    await this.afterCreate(repo, req, input.isMirror ? 'mirror' : 'migrate', { url: redactUrl(input.cloneUrl) });
    return this.byId(repo.id);
  }

  /** Fetch updates for a pull mirror. Used by the cron job and the "sync now" button. */
  async syncMirror(repoId: string): Promise<{ ok: boolean; error?: string }> {
    const repo = await this.byId(repoId);
    const mirror = await this.ctx.prisma.mirrorConfig.findUnique({ where: { repoId } });
    if (!repo.isMirror || !mirror) throw AppError.unprocessable('Repository is not a mirror');
    const started = Date.now();
    const auth = mirror.authUsername || mirror.authSecretEnc ? { username: mirror.authUsername, password: this.ctx.secrets.decrypt(mirror.authSecretEnc) } : undefined;
    const git = this.git.open(repo);
    const before = new Map((await git.listRefs('refs/heads/')).map((r) => [r.name, r.sha]));
    try {
      await this.git.storage.syncMirror(repo.relPath, mirror.remoteUrl, auth);
      const after = await git.listRefs('refs/heads/');
      const changed = after.filter((r) => before.get(r.name) !== r.sha).length + [...before.keys()].filter((n) => !after.some((r) => r.name === n)).length;
      const head = (await git.headBranch()) ?? repo.defaultBranch;
      await this.ctx.prisma.$transaction([
        this.ctx.prisma.mirrorConfig.update({
          where: { repoId },
          data: { lastSyncAt: new Date(), lastError: '', nextSyncAt: mirror.interval > 0 ? new Date(Date.now() + mirror.interval) : null },
        }),
        this.ctx.prisma.repository.update({
          where: { id: repoId },
          data: {
            isEmpty: after.length === 0,
            sizeBytes: BigInt(await git.sizeBytes()),
            numCommits: after.length ? await git.countCommits(head).catch(() => repo.numCommits) : 0,
            ...(changed > 0 ? { lastPushedAt: new Date() } : {}),
          },
        }),
      ]);
      this.logger.info({ repo: repo.relPath, changedRefs: changed, durationMs: Date.now() - started }, `mirror synced (${changed} refs changed)`);
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.ctx.prisma.mirrorConfig.update({
        where: { repoId },
        data: { lastError: message.slice(0, 2000), nextSyncAt: mirror.interval > 0 ? new Date(Date.now() + mirror.interval) : null },
      });
      this.logger.warn({ repo: repo.relPath, error: message }, 'mirror sync failed');
      return { ok: false, error: message };
    }
  }

  /** Convert a pull mirror to a regular repository */
  async convertMirror(repo: RepoWithOwner, req: FastifyRequest): Promise<void> {
    if (!repo.isMirror) throw AppError.unprocessable('Repository is not a mirror');
    await this.ctx.prisma.$transaction([
      this.ctx.prisma.mirrorConfig.deleteMany({ where: { repoId: repo.id } }),
      this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { isMirror: false } }),
    ]);
    await this.ctx.services.git.runner.run(['remote', 'remove', 'origin'], { cwd: this.git.storage.pathOf(repo.relPath) }).catch(() => undefined);
    await this.ctx.services.audit.fromRequest(req, { action: AUDIT_ACTIONS.repoUpdate, targetType: 'repo', targetId: repo.id, targetName: `${repo.owner.username}/${repo.name}`, detail: { convertMirror: true } });
  }

  /* ------------------------------- update ------------------------------- */

  async update(
    repo: RepoWithOwner,
    patch: {
      name?: string | undefined;
      description?: string | undefined;
      website?: string | undefined;
      topics?: string[] | undefined;
      isPrivate?: boolean | undefined;
      isTemplate?: boolean | undefined;
      defaultBranch?: string | undefined;
      enabledUnits?: string[] | undefined;
      allowMerge?: boolean | undefined;
      allowSquash?: boolean | undefined;
      allowRebase?: boolean | undefined;
      deleteBranchOnMerge?: boolean | undefined;
      allowForkPr?: boolean | undefined;
    },
    req: FastifyRequest,
  ): Promise<RepoWithOwner> {
    const data: Record<string, unknown> = {};
    const fullName = `${repo.owner.username}/${repo.name}`;

    if (patch.name !== undefined && patch.name !== repo.name) {
      if (patch.name.toLowerCase() !== repo.nameLower) await this.assertNameFree(repo.ownerId, patch.name);
      else {
        const err = validateName(patch.name, 'repo');
        if (err) throw AppError.unprocessable(err);
      }
      const newRel = RepoStorage.relPath(repo.owner.username, patch.name);
      await this.git.storage.move(repo.relPath, newRel);
      data.name = patch.name;
      data.nameLower = patch.name.toLowerCase();
      data.relPath = newRel;
      this.logger.info({ from: fullName, to: `${repo.owner.username}/${patch.name}` }, 'repository renamed');
    }
    if (patch.description !== undefined) data.description = patch.description;
    if (patch.website !== undefined) data.website = patch.website;
    if (patch.topics !== undefined) {
      const topics = patch.topics.map((t) => t.trim().toLowerCase()).filter((t) => /^[a-z0-9][a-z0-9-]{0,34}$/.test(t));
      data.topics = toCsv(topics);
    }
    if (patch.isPrivate !== undefined && patch.isPrivate !== repo.isPrivate) {
      if (!patch.isPrivate && !this.ctx.config.repository.allow_public_repos && !req.user?.isAdmin) {
        throw AppError.forbidden('Public repositories are disabled on this site');
      }
      data.isPrivate = patch.isPrivate;
      await this.ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.repoVisibility,
        targetType: 'repo',
        targetId: repo.id,
        targetName: fullName,
        detail: { private: patch.isPrivate },
      });
    }
    if (patch.isTemplate !== undefined) data.isTemplate = patch.isTemplate;
    if (patch.defaultBranch !== undefined && patch.defaultBranch !== repo.defaultBranch) {
      const git = this.git.open(repo);
      if (!repo.isEmpty && !(await git.refExists(`refs/heads/${patch.defaultBranch}`))) {
        throw AppError.unprocessable(`Branch "${patch.defaultBranch}" does not exist`);
      }
      if (!isValidBranchName(patch.defaultBranch)) throw AppError.unprocessable('Invalid branch name');
      await git.setHead(patch.defaultBranch);
      data.defaultBranch = patch.defaultBranch;
    }
    if (patch.enabledUnits !== undefined) data.enabledUnits = toCsv(patch.enabledUnits.length ? patch.enabledUnits : DEFAULT_REPO_UNITS);
    for (const k of ['allowMerge', 'allowSquash', 'allowRebase', 'deleteBranchOnMerge', 'allowForkPr'] as const) {
      if (patch[k] !== undefined) data[k] = patch[k];
    }
    const merged = { allowMerge: repo.allowMerge, allowSquash: repo.allowSquash, allowRebase: repo.allowRebase, ...data };
    if (!merged.allowMerge && !merged.allowSquash && !merged.allowRebase) {
      throw AppError.unprocessable('At least one merge style must be enabled');
    }

    if (Object.keys(data).length > 0) {
      await this.ctx.prisma.repository.update({ where: { id: repo.id }, data });
      await this.ctx.services.audit.fromRequest(req, {
        action: AUDIT_ACTIONS.repoUpdate,
        targetType: 'repo',
        targetId: repo.id,
        targetName: fullName,
        detail: { fields: Object.keys(data).filter((k) => k !== 'nameLower' && k !== 'relPath') },
      });
    }
    return this.byId(repo.id);
  }

  async setArchived(repo: RepoWithOwner, archived: boolean, req: FastifyRequest): Promise<RepoWithOwner> {
    if (repo.isArchived === archived) return repo;
    await this.ctx.prisma.repository.update({ where: { id: repo.id }, data: { isArchived: archived } });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.repoArchive,
      targetType: 'repo',
      targetId: repo.id,
      targetName: `${repo.owner.username}/${repo.name}`,
      detail: { archived },
    });
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, archived }, archived ? 'repository archived' : 'repository unarchived');
    return this.byId(repo.id);
  }

  /* ------------------------------- transfer ----------------------------- */

  async transfer(repo: RepoWithOwner, newOwner: User, teamIds: string[], req: FastifyRequest): Promise<RepoWithOwner> {
    if (newOwner.id === repo.ownerId) throw AppError.unprocessable('Repository already belongs to this owner');
    await this.assertNameFree(newOwner.id, repo.name);
    const actorId = subjectUserId(req.auth);
    if (!(await this.ctx.services.perms.canCreateRepoIn(req.auth, newOwner))) {
      throw AppError.forbidden(`You cannot create repositories in ${newOwner.username}`);
    }
    const prevOwner = repo.owner.username;
    const newRel = RepoStorage.relPath(newOwner.username, repo.name);
    await this.git.storage.move(repo.relPath, newRel);
    try {
      await this.ctx.prisma.$transaction(async (tx) => {
        await tx.repository.update({ where: { id: repo.id }, data: { ownerId: newOwner.id, ownerName: newOwner.username, relPath: newRel } });
        await tx.user.update({ where: { id: repo.ownerId }, data: { numRepos: { decrement: 1 } } });
        await tx.user.update({ where: { id: newOwner.id }, data: { numRepos: { increment: 1 } } });
        // Team access does not carry over between owners
        await tx.teamRepository.deleteMany({ where: { repoId: repo.id } });
        if (newOwner.type === 'org' && teamIds.length) {
          const teams = await tx.team.findMany({ where: { id: { in: teamIds }, orgId: newOwner.id }, select: { id: true } });
          for (const t of teams) await tx.teamRepository.create({ data: { teamId: t.id, repoId: repo.id } });
        }
        // The new owner is now the owner, not a collaborator
        await tx.collaborator.deleteMany({ where: { repoId: repo.id, userId: newOwner.id } });
      });
    } catch (err) {
      await this.git.storage.move(newRel, repo.relPath).catch((e) => this.logger.error({ err: e }, 'transfer rollback failed'));
      throw err;
    }
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.repoTransfer,
      targetType: 'repo',
      targetId: repo.id,
      targetName: `${newOwner.username}/${repo.name}`,
      detail: { from: prevOwner, to: newOwner.username },
    });
    this.logger.info({ repo: repo.name, from: prevOwner, to: newOwner.username }, 'repository transferred');
    const updated = await this.byId(repo.id);
    this.ctx.events.publish({
      type: 'repository.transferred',
      repo: toEventRepo(updated),
      actor: { id: actorId, username: req.user?.username ?? '' },
      previousOwner: prevOwner,
    });
    return updated;
  }

  /* -------------------------------- delete ------------------------------ */

  async deleteRepo(repo: Repository, req: FastifyRequest | null): Promise<void> {
    const full = await this.byId(repo.id);
    const fullName = `${full.owner.username}/${full.name}`;
    // Detach forks so they survive their parent
    await this.ctx.prisma.repository.updateMany({ where: { forkFromId: repo.id }, data: { forkFromId: null } });
    await this.ctx.prisma.$transaction([
      this.ctx.prisma.repository.delete({ where: { id: repo.id } }),
      this.ctx.prisma.user.update({ where: { id: repo.ownerId }, data: { numRepos: { decrement: 1 } } }),
      ...(repo.forkFromId ? [this.ctx.prisma.repository.updateMany({ where: { id: repo.forkFromId }, data: { numForks: { decrement: 1 } } })] : []),
    ]);
    await this.git.storage.remove(repo.relPath).catch((err) => this.logger.error({ err, repo: repo.relPath }, 'failed to remove repository from disk'));
    await this.ctx.services.lfs.cleanupRepo(repo.id).catch((err: unknown) => this.logger.warn({ err, repoId: repo.id }, 'LFS cleanup failed'));
    if (req) {
      await this.ctx.services.audit.fromRequest(req, { action: AUDIT_ACTIONS.repoDelete, targetType: 'repo', targetId: repo.id, targetName: fullName });
    }
    this.logger.info({ repo: fullName }, 'repository deleted');
    this.ctx.events.publish({ type: 'repository.deleted', repo: toEventRepo(full), actor: { id: req?.user?.id ?? null, username: req?.user?.username ?? 'system' } });
  }

  /* --------------------------- stats & metadata ------------------------- */

  /** Recompute size / emptiness / commit count after pushes */
  async refreshStats(repoId: string): Promise<void> {
    const repo = await this.byId(repoId);
    const git = this.git.open(repo);
    const empty = await git.isEmpty();
    let defaultBranch = repo.defaultBranch;
    if (!empty && !(await git.refExists(`refs/heads/${defaultBranch}`))) {
      // First push to an empty repo with a different branch name: adopt it
      const first = (await git.listRefs('refs/heads/'))[0];
      if (first) {
        defaultBranch = first.name;
        await git.setHead(defaultBranch);
      }
    }
    await this.ctx.prisma.repository.update({
      where: { id: repoId },
      data: {
        isEmpty: empty,
        defaultBranch,
        sizeBytes: BigInt(await git.sizeBytes()),
        numCommits: empty ? 0 : await git.countCommits(defaultBranch).catch(() => repo.numCommits),
      },
    });
  }

  units(repo: Repository): string[] {
    return parseCsv(repo.enabledUnits);
  }
}

export function splitUrlCredentials(url: string): { url: string; username: string; password: string } {
  try {
    const u = new URL(url);
    const username = decodeURIComponent(u.username);
    const password = decodeURIComponent(u.password);
    u.username = '';
    u.password = '';
    return { url: u.toString(), username, password };
  } catch {
    return { url, username: '', password: '' };
  }
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    if (u.username) u.username = '***';
    return u.toString();
  } catch {
    return url;
  }
}
