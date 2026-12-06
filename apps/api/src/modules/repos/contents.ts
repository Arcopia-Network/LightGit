/**
 * Code browsing and editing: tree, file contents, raw, commits, diffs,
 * compare, blame, branches, tags, archives and web commits.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AppError,
  bestGlobMatch,
  createBranchSchema,
  createFileSchema,
  createTagSchema,
  deleteFileSchema,
  detectLanguage,
  isBinaryPath,
  isImagePath,
  isMarkdownPath,
  isValidBranchName,
  sanitizeRepoFilePath,
} from '@lightgit/shared';
import { GitError, LOCAL_TRANSPORT_ENV, ZERO_SHA, type GitCommit, type Repo, type FileChange } from '@lightgit/git-core';
import { requireUser } from '../../plugins/auth.js';
import { loadRepo, repoParams, webAuthor } from './common.js';
import { serializeCommit, serializeCommits as serializeCommitsShared, usersByEmail } from './commit-serializer.js';
import { toEventRepo, type RepoWithOwner } from '../../services/repos.js';

const refQuery = z.object({ ref: z.string().max(255).optional() });

function gitToApp(err: unknown): unknown {
  if (err instanceof GitError) {
    if (/invalid (revision|path)|unknown revision|bad revision|not a valid object|does not exist|Not a valid object name/i.test(err.message)) {
      return AppError.notFound('Revision or path not found');
    }
    return AppError.git(err.message);
  }
  return err;
}

/** Parse "<path>" from the wildcard, rejecting traversal */
function cleanPath(raw: string | undefined): string {
  const p = sanitizeRepoFilePath(decodeURIComponent(raw ?? ''));
  if (p === null) throw AppError.badRequest('Invalid path');
  return p;
}

export const contentRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const limits = {
    maxFiles: ctx.config.git.max_diff_files,
    maxLines: ctx.config.git.max_diff_lines,
    maxLineChars: ctx.config.git.max_diff_line_chars,
  };

  /** Map committer/author emails to users (one query per page) */
  const userMap = (emails: string[]) => usersByEmail(ctx, emails);
  const serializeCommits = (repo: RepoWithOwner, git: Repo, commits: GitCommit[]) => serializeCommitsShared(ctx, repo, git, commits);

  /** Resolve `ref` (default branch when omitted) to a commit sha */
  async function resolveRef(repo: RepoWithOwner, git: Repo, ref?: string): Promise<{ ref: string; sha: string }> {
    if (repo.isEmpty) throw AppError.notFound('Repository is empty');
    const name = ref || repo.defaultBranch;
    try {
      const sha = await git.resolve(name);
      if (!sha) throw AppError.notFound(`Ref "${name}" not found`);
      return { ref: name, sha };
    } catch (err) {
      throw gitToApp(err);
    }
  }

  /* ------------------------------ refs ---------------------------------- */

  app.get('/repos/:owner/:repo/branches', { schema: { tags: ['code'], summary: 'List branches', params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    if (repo.isEmpty) return [];
    const git = ctx.services.git.open(repo);
    const branches = await git.branches(repo.defaultBranch);
    const rules = await ctx.services.protection.rules(repo.id);
    const users = await userMap(branches.map((b) => b.commit.author.email));
    return branches.map((b) => ({
      name: b.name,
      sha: b.sha,
      isDefault: b.isDefault,
      ahead: b.ahead ?? 0,
      behind: b.behind ?? 0,
      protected: Boolean(bestGlobMatch(rules, b.name)),
      commit: serializeCommit(b.commit, users, null),
    }));
  });

  app.post(
    '/repos/:owner/:repo/branches',
    { schema: { tags: ['code'], summary: 'Create a branch', params: repoParams, body: createBranchSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      if (!isValidBranchName(req.body.name)) throw AppError.unprocessable('Invalid branch name');
      const git = ctx.services.git.open(repo);
      if (await git.refExists(`refs/heads/${req.body.name}`)) throw AppError.conflict('Branch already exists');
      const { sha } = await resolveRef(repo, git, req.body.from);
      try {
        await git.updateRef(`refs/heads/${req.body.name}`, sha, ZERO_SHA, ctx.services.git.hookEnv(ctx.services.repos.pushContext(repo, req)));
      } catch (err) {
        throw gitToApp(err);
      }
      await ctx.services.push.postReceive({ context: ctx.services.repos.pushContext(repo, req), updates: [{ oldSha: ZERO_SHA, newSha: sha, ref: `refs/heads/${req.body.name}` }], pushOptions: [] });
      return reply.status(201).send({ name: req.body.name, sha });
    },
  );

  app.delete(
    '/repos/:owner/:repo/branches/*',
    { schema: { tags: ['code'], summary: 'Delete a branch', params: repoParams.extend({ '*': z.string() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      const name = req.params['*'];
      if (name === repo.defaultBranch) throw AppError.unprocessable('The default branch cannot be deleted');
      const git = ctx.services.git.open(repo);
      const sha = await git.resolve(`refs/heads/${name}`);
      if (!sha) throw AppError.notFound('Branch not found');
      const push = ctx.services.repos.pushContext(repo, req);
      const decision = await ctx.services.push.preReceive({ context: push, updates: [{ oldSha: sha, newSha: ZERO_SHA, ref: `refs/heads/${name}` }], pushOptions: [] });
      if (!decision.allow) throw new AppError('protected_branch', (decision.error ?? 'Rejected').replace(/^LightGit: /, ''));
      await git.deleteRef(`refs/heads/${name}`, sha);
      await ctx.services.push.postReceive({ context: push, updates: [{ oldSha: sha, newSha: ZERO_SHA, ref: `refs/heads/${name}` }], pushOptions: [] });
      return { ok: true };
    },
  );

  app.get('/repos/:owner/:repo/tags', { schema: { tags: ['code'], summary: 'List tags', params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    if (repo.isEmpty) return [];
    const git = ctx.services.git.open(repo);
    const tags = await git.tags();
    const commits = await git.commitsBySha(tags.map((t) => t.commitSha));
    const releases = await ctx.prisma.release.findMany({ where: { repoId: repo.id, tagName: { in: tags.map((t) => t.name) } }, select: { tagName: true, id: true, isDraft: true } });
    return tags.map((t) => {
      const c = commits.get(t.commitSha);
      return {
        name: t.name,
        sha: t.sha,
        commitSha: t.commitSha,
        annotated: t.annotated,
        message: t.message,
        tagger: t.tagger,
        date: t.tagger?.date ?? c?.committer.date ?? null,
        release: releases.find((r) => r.tagName === t.name && !r.isDraft)?.id ?? null,
      };
    });
  });

  app.post(
    '/repos/:owner/:repo/tags',
    { schema: { tags: ['code'], summary: 'Create a tag', params: repoParams, body: createTagSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      if (!isValidBranchName(req.body.name)) throw AppError.unprocessable('Invalid tag name');
      const git = ctx.services.git.open(repo);
      if (await git.refExists(`refs/tags/${req.body.name}`)) throw AppError.conflict('Tag already exists');
      const { sha } = await resolveRef(repo, git, req.body.target);
      await git.createTag(req.body.name, sha, req.body.message ? { message: req.body.message, tagger: webAuthor(req) } : {});
      await ctx.services.push.postReceive({ context: ctx.services.repos.pushContext(repo, req), updates: [{ oldSha: ZERO_SHA, newSha: sha, ref: `refs/tags/${req.body.name}` }], pushOptions: [] });
      return reply.status(201).send({ name: req.body.name, commitSha: sha });
    },
  );

  app.delete(
    '/repos/:owner/:repo/tags/*',
    { schema: { tags: ['code'], summary: 'Delete a tag', params: repoParams.extend({ '*': z.string() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      const name = req.params['*'];
      const git = ctx.services.git.open(repo);
      const out = (await git.git.text(['rev-parse', '--verify', '--quiet', `refs/tags/${name}`], { cwd: git.dir }).catch(() => '')).trim();
      if (!out) throw AppError.notFound('Tag not found');
      await git.deleteRef(`refs/tags/${name}`, out);
      await ctx.prisma.release.updateMany({ where: { repoId: repo.id, tagName: name }, data: { isDraft: true, sha: '' } });
      await ctx.services.push.postReceive({ context: ctx.services.repos.pushContext(repo, req), updates: [{ oldSha: out, newSha: ZERO_SHA, ref: `refs/tags/${name}` }], pushOptions: [] });
      return { ok: true };
    },
  );

  /* ------------------------------- tree --------------------------------- */

  app.get(
    '/repos/:owner/:repo/tree/*',
    {
      schema: {
        tags: ['code'],
        summary: 'List a directory with last commits',
        params: repoParams.extend({ '*': z.string() }),
        querystring: refQuery.extend({ lastCommits: z.coerce.boolean().default(true) }),
      },
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const git = ctx.services.git.open(repo);
      const { ref, sha } = await resolveRef(repo, git, req.query.ref);
      const dir = cleanPath(req.params['*']);
      let entries;
      try {
        const e = await git.entry(sha, dir);
        if (!e) throw AppError.notFound('Path not found');
        if (e.type !== 'dir') throw AppError.unprocessable('Path is a file');
        entries = await git.tree(sha, dir);
      } catch (err) {
        throw gitToApp(err);
      }
      const lfsPointers = new Set<string>();
      for (const e of entries) {
        if (e.type === 'file' && e.size > 0 && e.size < 1024) {
          const head = (await git.blob(e.sha, 2048)).toString('utf8');
          if (head.startsWith('version https://git-lfs.github.com/spec/v1')) lfsPointers.add(e.path);
        }
      }
      let lastCommits = new Map<string, GitCommit>();
      if (req.query.lastCommits && entries.length <= 500) {
        lastCommits = await git.lastCommitsForPaths(sha, entries.map((e) => e.path));
      }
      const [latest] = await git.log({ rev: sha, ...(dir ? { path: dir } : {}), limit: 1 });
      const users = await userMap([...lastCommits.values(), ...(latest ? [latest] : [])].map((c) => c.author.email));
      const readme = entries.find((e) => e.type === 'file' && /^readme(\.(md|markdown|txt|rst))?$/i.test(e.name));
      return {
        ref,
        sha,
        path: dir,
        entries: entries.map((e) => {
          const c = lastCommits.get(e.path);
          return {
            ...e,
            isLfs: lfsPointers.has(e.path),
            lastCommit: c ? { sha: c.sha, title: c.title, date: c.committer.date, author: c.author.name } : null,
          };
        }),
        latestCommit: latest ? serializeCommit(latest, users, null) : null,
        commitCount: await git.countCommits(sha, dir || undefined),
        readme: readme ? readme.path : null,
      };
    },
  );

  /* ------------------------------- files -------------------------------- */

  async function readFile(git: Repo, sha: string, filePath: string) {
    const entry = await git.entry(sha, filePath).catch((err) => {
      throw gitToApp(err);
    });
    if (!entry) throw AppError.notFound('File not found');
    if (entry.type === 'dir') throw AppError.unprocessable('Path is a directory');
    return entry;
  }

  app.get(
    '/repos/:owner/:repo/contents/*',
    {
      schema: { tags: ['code'], summary: 'Get file metadata and content', params: repoParams.extend({ '*': z.string() }), querystring: refQuery },
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const git = ctx.services.git.open(repo);
      const { ref, sha } = await resolveRef(repo, git, req.query.ref);
      const filePath = cleanPath(req.params['*']);
      const entry = await readFile(git, sha, filePath);
      const maxPreview = ctx.config.storage.max_blob_preview_size;
      const base = {
        ref,
        commitSha: sha,
        path: entry.path,
        name: entry.name,
        sha: entry.sha,
        size: entry.size,
        mode: entry.mode,
        type: entry.type,
        language: detectLanguage(entry.path),
        isImage: isImagePath(entry.path),
        isMarkdown: isMarkdownPath(entry.path),
      };
      if (entry.type === 'submodule') return { ...base, encoding: 'none', content: null, isBinary: false, isLfs: false, tooLarge: false };
      if (entry.size > maxPreview) return { ...base, encoding: 'none', content: null, isBinary: isBinaryPath(entry.path), isLfs: false, tooLarge: true };
      const buf = await git.blob(entry.sha);
      const text = buf.toString('utf8');
      if (text.startsWith('version https://git-lfs.github.com/spec/v1')) {
        const oid = /oid sha256:([0-9a-f]{64})/.exec(text)?.[1] ?? '';
        const size = Number(/size (\d+)/.exec(text)?.[1] ?? 0);
        const stored = oid ? await ctx.services.lfs.hasObject(repo.id, oid) : null;
        return { ...base, encoding: 'none', content: null, isBinary: isBinaryPath(entry.path), isLfs: true, lfs: { oid, size, stored: Boolean(stored) }, tooLarge: false };
      }
      const binary = buf.includes(0) || isBinaryPath(entry.path);
      const [last] = await git.log({ rev: sha, path: entry.path, limit: 1 });
      return {
        ...base,
        isBinary: binary,
        isLfs: false,
        tooLarge: false,
        encoding: binary ? 'base64' : 'utf-8',
        content: binary ? (isImagePath(entry.path) ? buf.toString('base64') : null) : text,
        lines: binary ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0),
        lastCommit: last ? { sha: last.sha, title: last.title, date: last.committer.date, author: last.author.name } : null,
      };
    },
  );

  const sendRaw = async (req: FastifyRequest<{ Params: { owner: string; repo: string; '*': string }; Querystring: { ref?: string; download?: boolean } }>, reply: FastifyReply) => {
    const { repo } = await loadRepo(ctx, req, req.params);
    const git = ctx.services.git.open(repo);
    const { sha } = await resolveRef(repo, git, req.query.ref);
    const filePath = cleanPath(req.params['*']);
    const entry = await readFile(git, sha, filePath);
    const head = entry.size < 1024 ? (await git.blob(entry.sha)).toString('utf8') : '';
    // Serve the real content for LFS pointers when the object is stored
    if (head.startsWith('version https://git-lfs.github.com/spec/v1')) {
      const oid = /oid sha256:([0-9a-f]{64})/.exec(head)?.[1];
      if (oid && (await ctx.services.lfs.hasObject(repo.id, oid))) {
        const size = await ctx.services.lfs.fileSize(oid);
        void reply.header('content-length', String(size));
        void reply.type(contentTypeFor(entry.name));
        return reply.send(ctx.services.lfs.download(oid));
      }
    }
    void reply.header('content-length', String(entry.size));
    void reply.type(contentTypeFor(entry.name));
    // Never let user content execute in our origin
    void reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
    void reply.header('x-content-type-options', 'nosniff');
    if (req.query.download) void reply.header('content-disposition', `attachment; filename="${encodeURIComponent(entry.name)}"`);
    return reply.send(git.blobStream(entry.sha).stdout);
  };

  app.get(
    '/repos/:owner/:repo/raw/*',
    { schema: { tags: ['code'], summary: 'Download a raw file', params: repoParams.extend({ '*': z.string() }), querystring: refQuery.extend({ download: z.coerce.boolean().default(false) }) } },
    (req, reply) => sendRaw(req as unknown as Parameters<typeof sendRaw>[0], reply),
  );

  /** Create / update / delete / rename files with a single commit */
  async function webCommit(
    req: FastifyRequest,
    repo: RepoWithOwner,
    input: { branch?: string | undefined; newBranch?: string | undefined; message: string; changes: FileChange[]; expectedBlob?: { path: string; sha: string } | undefined },
  ) {
    const git = ctx.services.git.open(repo);
    const branch = input.branch || repo.defaultBranch;
    const targetBranch = input.newBranch || branch;
    if (input.newBranch && !isValidBranchName(input.newBranch)) throw AppError.unprocessable('Invalid branch name');

    let parent: string | null = null;
    if (!repo.isEmpty) {
      parent = await git.resolve(`refs/heads/${branch}`);
      if (!parent) throw AppError.notFound(`Branch "${branch}" not found`);
    } else if (branch !== repo.defaultBranch) {
      throw AppError.unprocessable('The first commit must be made on the default branch');
    }
    if (input.newBranch && (await git.refExists(`refs/heads/${input.newBranch}`))) throw AppError.conflict(`Branch "${input.newBranch}" already exists`);

    if (input.expectedBlob && parent) {
      const current = await git.entry(parent, input.expectedBlob.path);
      if (!current || current.sha !== input.expectedBlob.sha) {
        throw AppError.conflict('The file has been changed since you started editing. Reload to get the latest version.');
      }
    }
    const max = ctx.config.storage.max_editable_file_size;
    for (const c of input.changes) {
      if ((c.action === 'upsert' || c.action === 'move') && c.content && c.content.length > max) {
        throw new AppError('payload_too_large', `File exceeds the editor size limit of ${max} bytes`);
      }
    }

    const push = ctx.services.repos.pushContext(repo, req);
    let newSha: string;
    try {
      newSha = await git.commitChanges({
        branch: targetBranch,
        parent,
        message: input.message,
        author: webAuthor(req),
        changes: input.changes,
        dryRun: true,
      });
    } catch (err) {
      if (err instanceof GitError && /nothing to commit/.test(err.message)) throw AppError.unprocessable('No changes to commit');
      if (err instanceof GitError && /does not exist|not found/.test(err.message)) throw AppError.notFound(err.message);
      throw gitToApp(err);
    }
    const oldSha = input.newBranch ? ZERO_SHA : parent ?? ZERO_SHA;
    const update = { oldSha, newSha, ref: `refs/heads/${targetBranch}` };
    // Web commits go through the same checks as pushes (protection, signing, ...)
    const decision = await ctx.services.push.preReceive({ context: push, updates: [update], pushOptions: [] });
    if (!decision.allow) throw new AppError('protected_branch', (decision.error ?? 'Rejected').replace(/^LightGit: /, ''));
    try {
      await git.updateRef(update.ref, newSha, oldSha);
    } catch {
      throw AppError.conflict('The branch was updated by someone else. Please retry.');
    }
    await ctx.services.push.postReceive({ context: push, updates: [update], pushOptions: [] });
    const commit = await git.commit(newSha);
    return { branch: targetBranch, commit: commit ? (await serializeCommits(repo, git, [commit]))[0] : { sha: newSha } };
  }

  app.post(
    '/repos/:owner/:repo/contents/*',
    { schema: { tags: ['code'], summary: 'Create or update a file', params: repoParams.extend({ '*': z.string() }), body: createFileSchema.extend({ fromPath: z.string().max(4096).optional() }) }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      const filePath = cleanPath(req.params['*']);
      if (!filePath) throw AppError.badRequest('A file path is required');
      const content = req.body.encoding === 'base64' ? Buffer.from(req.body.content, 'base64') : Buffer.from(req.body.content, 'utf8');
      const fromPath = req.body.fromPath ? cleanPath(req.body.fromPath) : null;
      const git = ctx.services.git.open(repo);
      if (!repo.isEmpty && !req.body.sha && !fromPath) {
        const tip = await git.resolve(`refs/heads/${req.body.branch || repo.defaultBranch}`);
        if (tip && (await git.entry(tip, filePath))) throw AppError.conflict('A file with this path already exists');
      }
      const changes: FileChange[] =
        fromPath && fromPath !== filePath ? [{ action: 'move', from: fromPath, path: filePath, content }] : [{ action: 'upsert', path: filePath, content }];
      const result = await webCommit(req, repo, {
        branch: req.body.branch,
        newBranch: req.body.newBranch,
        message: req.body.message,
        changes,
        ...(req.body.sha ? { expectedBlob: { path: fromPath ?? filePath, sha: req.body.sha } } : {}),
      });
      return reply.status(req.body.sha ? 200 : 201).send(result);
    },
  );

  app.delete(
    '/repos/:owner/:repo/contents/*',
    { schema: { tags: ['code'], summary: 'Delete a file', params: repoParams.extend({ '*': z.string() }), body: deleteFileSchema }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      const filePath = cleanPath(req.params['*']);
      if (repo.isEmpty) throw AppError.notFound('File not found');
      return webCommit(req, repo, {
        branch: req.body.branch,
        newBranch: req.body.newBranch,
        message: req.body.message,
        changes: [{ action: 'delete', path: filePath }],
        ...(req.body.sha ? { expectedBlob: { path: filePath, sha: req.body.sha } } : {}),
      });
    },
  );

  /** Upload several files at once (web "upload files") */
  app.post(
    '/repos/:owner/:repo/upload',
    {
      schema: {
        tags: ['code'],
        summary: 'Commit multiple files (base64) in one commit',
        params: repoParams,
        body: z.object({
          message: z.string().min(1).max(2000),
          branch: z.string().max(255).optional(),
          newBranch: z.string().max(255).optional(),
          directory: z.string().max(4096).default(''),
          files: z.array(z.object({ path: z.string().min(1).max(4096), content: z.string() })).min(1).max(100),
        }),
      },
      preHandler: requireUser,
    },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      const dir = cleanPath(req.body.directory);
      const changes: FileChange[] = req.body.files.map((f) => {
        const p = cleanPath(dir ? `${dir}/${f.path}` : f.path);
        if (!p) throw AppError.badRequest('Invalid file path');
        return { action: 'upsert', path: p, content: Buffer.from(f.content, 'base64') };
      });
      return reply.status(201).send(await webCommit(req, repo, { branch: req.body.branch, newBranch: req.body.newBranch, message: req.body.message, changes }));
    },
  );

  /* ------------------------------ commits ------------------------------- */

  app.get(
    '/repos/:owner/:repo/commits',
    {
      schema: {
        tags: ['code'],
        summary: 'Commit history',
        params: repoParams,
        querystring: refQuery.extend({
          path: z.string().max(4096).optional(),
          author: z.string().max(100).optional(),
          since: z.string().max(40).optional(),
          until: z.string().max(40).optional(),
          page: z.coerce.number().int().min(1).default(1),
          limit: z.coerce.number().int().min(1).max(100).default(30),
        }),
      },
    },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      if (repo.isEmpty) return { data: [], page: 1, limit: req.query.limit, total: 0 };
      const git = ctx.services.git.open(repo);
      const { sha } = await resolveRef(repo, git, req.query.ref);
      const filePath = req.query.path ? cleanPath(req.query.path) : undefined;
      const limit = req.query.limit;
      const commits = await git
        .log({
          rev: sha,
          ...(filePath ? { path: filePath } : {}),
          ...(req.query.author ? { author: req.query.author } : {}),
          ...(req.query.since ? { since: req.query.since } : {}),
          ...(req.query.until ? { until: req.query.until } : {}),
          skip: (req.query.page - 1) * limit,
          limit,
        })
        .catch((err) => {
          throw gitToApp(err);
        });
      const total = req.query.author || req.query.since || req.query.until ? -1 : await git.countCommits(sha, filePath);
      void reply.header('X-Total-Count', String(total));
      return { data: await serializeCommits(repo, git, commits), page: req.query.page, limit, total };
    },
  );

  app.get(
    '/repos/:owner/:repo/commits/:sha',
    { schema: { tags: ['code'], summary: 'Commit with diff and signature', params: repoParams.extend({ sha: z.string().max(255) }) } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const git = ctx.services.git.open(repo);
      const { sha } = await resolveRef(repo, git, req.params.sha);
      const commit = await git.commit(sha);
      if (!commit) throw AppError.notFound('Commit not found');
      const [serialized] = await serializeCommits(repo, git, [commit]);
      const diff = await git.commitDiff(sha, limits).catch((err) => {
        throw gitToApp(err);
      });
      const branches = await git.git
        .text(['branch', '--contains', sha, '--format=%(refname:short)'], { cwd: git.dir })
        .then((s) => s.split('\n').filter(Boolean).slice(0, 20))
        .catch(() => []);
      const statuses = await ctx.prisma.commitStatus.findMany({ where: { repoId: repo.id, sha }, orderBy: { createdAt: 'desc' } });
      return { ...serialized, branches, diff, statuses: latestStatuses(statuses) };
    },
  );

  app.get(
    '/repos/:owner/:repo/commits/:sha/patch',
    { schema: { tags: ['code'], summary: 'Commit as a patch file', params: repoParams.extend({ sha: z.string().max(255) }) } },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const git = ctx.services.git.open(repo);
      const { sha } = await resolveRef(repo, git, req.params.sha);
      const commit = await git.commit(sha);
      if (!commit) throw AppError.notFound('Commit not found');
      const text = await git.git.text(['format-patch', '-1', '--stdout', sha], { cwd: git.dir });
      return reply.type('text/plain; charset=utf-8').send(text);
    },
  );

  /** Commit statuses (CI results) */
  app.get(
    '/repos/:owner/:repo/commits/:sha/statuses',
    { schema: { tags: ['code'], params: repoParams.extend({ sha: z.string().max(255) }) } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const git = ctx.services.git.open(repo);
      const { sha } = await resolveRef(repo, git, req.params.sha);
      const rows = await ctx.prisma.commitStatus.findMany({ where: { repoId: repo.id, sha }, orderBy: { createdAt: 'desc' } });
      return { sha, state: combinedState(latestStatuses(rows)), statuses: latestStatuses(rows) };
    },
  );

  app.post(
    '/repos/:owner/:repo/statuses/:sha',
    {
      schema: {
        tags: ['code'],
        summary: 'Create a commit status',
        params: repoParams.extend({ sha: z.string().regex(/^[0-9a-f]{40,64}$/) }),
        body: z.object({
          state: z.enum(['pending', 'success', 'failure', 'error']),
          context: z.string().min(1).max(255).default('default'),
          targetUrl: z.string().max(2048).default(''),
          description: z.string().max(1000).default(''),
        }),
      },
      preHandler: requireUser,
    },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'code', 'write');
      const git = ctx.services.git.open(repo);
      if (!(await git.commit(req.params.sha))) throw AppError.notFound('Commit not found');
      const row = await ctx.prisma.commitStatus.create({ data: { repoId: repo.id, sha: req.params.sha, creatorId: req.user?.id ?? null, ...req.body } });
      ctx.events.publish({
        type: 'status',
        repo: toEventRepo(repo),
        actor: { id: req.user?.id ?? null, username: req.user?.username ?? '' },
        sha: row.sha,
        state: row.state,
        context: row.context,
        targetUrl: row.targetUrl,
        description: row.description,
      });
      return reply.status(201).send(serializeStatus(row));
    },
  );

  /* ------------------------------ compare ------------------------------- */

  app.get(
    '/repos/:owner/:repo/compare/*',
    {
      schema: {
        tags: ['code'],
        summary: 'Compare two refs (base...head), optionally across forks (owner:branch)',
        params: repoParams.extend({ '*': z.string() }),
      },
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const spec = decodeURIComponent(req.params['*']);
      const m = /^(.+?)(\.\.\.?)(.+)$/.exec(spec);
      if (!m) throw AppError.badRequest('Expected "base...head"');
      const [, baseRef = '', , headSpec = ''] = m;
      const git = ctx.services.git.open(repo);
      const base = await resolveRef(repo, git, baseRef);

      // head may live in a fork: "owner:branch"
      let headRepo = repo;
      let headRef = headSpec;
      const colon = headSpec.indexOf(':');
      if (colon > 0) {
        const forkOwner = headSpec.slice(0, colon);
        headRef = headSpec.slice(colon + 1);
        const fork = await ctx.prisma.repository.findFirst({
          where: {
            ownerName: { equals: forkOwner },
            deletedAt: null,
            OR: [{ id: repo.id }, { forkFromId: repo.id }, ...(repo.forkFromId ? [{ id: repo.forkFromId }, { forkFromId: repo.forkFromId }] : [])],
          },
          include: { owner: true },
        });
        const forkRepo = fork ?? (await ctx.services.repos.find(forkOwner, repo.name));
        if (!forkRepo) throw AppError.notFound(`No fork of this repository owned by ${forkOwner}`);
        await ctx.services.perms.assertRepo(req.auth, forkRepo, 'code', 'read');
        headRepo = forkRepo;
      }
      const headGit = ctx.services.git.open(headRepo);
      const head = await resolveRef(headRepo, headGit, headRef);

      // Cross-repo: fetch the head commit into a private ref of the base repo
      if (headRepo.id !== repo.id) {
        await git.git.run(['fetch', '--quiet', '--no-tags', ctx.services.git.storage.pathOf(headRepo.relPath), `+${head.sha}:refs/lightgit/compare/${head.sha}`], {
          cwd: git.dir,
          env: LOCAL_TRANSPORT_ENV,
        });
      }
      const mergeBase = await git.mergeBase(base.sha, head.sha);
      const commits = await git.commitsBetween(base.sha, head.sha, 250);
      const diff = await git.diff(mergeBase ?? base.sha, head.sha, limits).catch((err) => {
        throw gitToApp(err);
      });
      const counts = await git.aheadBehind(base.sha, head.sha);
      const mergeable = mergeBase ? (await git.mergeTree(base.sha, head.sha)).clean : false;
      if (headRepo.id !== repo.id) await git.deleteRef(`refs/lightgit/compare/${head.sha}`).catch(() => undefined);
      return {
        base: { ref: base.ref, sha: base.sha, repo: `${repo.owner.username}/${repo.name}` },
        head: { ref: head.ref, sha: head.sha, repo: `${headRepo.owner.username}/${headRepo.name}` },
        mergeBase,
        ahead: counts.ahead,
        behind: counts.behind,
        mergeable,
        commits: await serializeCommits(repo, git, commits),
        diff,
      };
    },
  );

  /* ------------------------------- blame -------------------------------- */

  app.get(
    '/repos/:owner/:repo/blame/*',
    { schema: { tags: ['code'], summary: 'Line-by-line blame', params: repoParams.extend({ '*': z.string() }), querystring: refQuery } },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const git = ctx.services.git.open(repo);
      const { ref, sha } = await resolveRef(repo, git, req.query.ref);
      const filePath = cleanPath(req.params['*']);
      const entry = await readFile(git, sha, filePath);
      if (entry.size > ctx.config.storage.max_blob_preview_size) throw new AppError('payload_too_large', 'File is too large to blame');
      const ranges = await git.blame(sha, filePath).catch((err) => {
        throw gitToApp(err);
      });
      const users = await userMap(ranges.map((r) => r.author.email));
      return {
        ref,
        sha,
        path: filePath,
        language: detectLanguage(filePath),
        ranges: ranges.map((r) => ({ ...r, author: { ...r.author, user: users.get(r.author.email.toLowerCase()) ?? null } })),
      };
    },
  );

  /* ------------------------------ archives ------------------------------ */

  app.get(
    '/repos/:owner/:repo/archive/*',
    { schema: { tags: ['code'], summary: 'Download a source archive (<ref>.zip / <ref>.tar.gz)', params: repoParams.extend({ '*': z.string() }) } },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params);
      const raw = decodeURIComponent(req.params['*']);
      const m = /^(.+)\.(zip|tar\.gz)$/.exec(raw);
      if (!m) throw AppError.badRequest('Archive must end with .zip or .tar.gz');
      const git = ctx.services.git.open(repo);
      const { sha } = await resolveRef(repo, git, m[1]);
      const format = m[2] as 'zip' | 'tar.gz';
      const safeRef = (m[1] ?? '').replace(/[^A-Za-z0-9._-]+/g, '-');
      const prefix = `${repo.name}-${safeRef}`;
      const child = git.archiveStream(sha, format, prefix);
      void reply
        .type(format === 'zip' ? 'application/zip' : 'application/gzip')
        .header('content-disposition', `attachment; filename="${prefix}.${format}"`);
      ctx.logger.child({ module: 'repo' }).info({ repo: `${repo.owner.username}/${repo.name}`, ref: m[1], format }, 'archive download');
      return reply.send(child.stdout);
    },
  );
};

/* ------------------------------ helpers -------------------------------- */

type StatusRow = { id: string; state: string; context: string; targetUrl: string; description: string; createdAt: Date; sha: string };

function serializeStatus(s: StatusRow) {
  return { id: s.id, sha: s.sha, state: s.state, context: s.context, targetUrl: s.targetUrl, description: s.description, createdAt: s.createdAt.toISOString() };
}

/** Keep only the newest status per context */
export function latestStatuses(rows: StatusRow[]) {
  const seen = new Set<string>();
  const out: ReturnType<typeof serializeStatus>[] = [];
  for (const r of rows) {
    if (seen.has(r.context)) continue;
    seen.add(r.context);
    out.push(serializeStatus(r));
  }
  return out;
}

export function combinedState(statuses: Array<{ state: string }>): 'success' | 'failure' | 'pending' | 'none' {
  if (statuses.length === 0) return 'none';
  if (statuses.some((s) => s.state === 'failure' || s.state === 'error')) return 'failure';
  if (statuses.some((s) => s.state === 'pending')) return 'pending';
  return 'success';
}

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  avif: 'image/avif',
  pdf: 'application/pdf',
  json: 'application/json; charset=utf-8',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  zip: 'application/zip',
  gz: 'application/gzip',
};

function contentTypeFor(name: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  // Text (including html/js) is always served as plain text to prevent XSS
  return MIME[ext] ?? 'text/plain; charset=utf-8';
}
