/**
 * Git Smart HTTP transport + Git LFS + internal hook endpoints.
 *
 *   GET  /:owner/:repo(.git)/info/refs?service=git-upload-pack|git-receive-pack
 *   POST /:owner/:repo(.git)/git-upload-pack
 *   POST /:owner/:repo(.git)/git-receive-pack
 *   POST /:owner/:repo(.git)/info/lfs/objects/batch          (LFS batch API)
 *   PUT  /:owner/:repo(.git)/info/lfs/objects/:oid            (LFS upload, token auth)
 *   GET  /:owner/:repo(.git)/info/lfs/objects/:oid            (LFS download)
 *   POST /:owner/:repo(.git)/info/lfs/verify
 *   *    /:owner/:repo(.git)/info/lfs/locks...                (LFS locks API)
 *   POST /internal/hooks/:hook                                (server hooks, loopback only)
 *
 * Both protocol v0/v1 and v2 (Git-Protocol header) are supported: git itself
 * implements v2 when GIT_PROTOCOL is passed through.
 */
import { createGunzip } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ChildProcess } from 'node:child_process';
import { Transform, pipeline, type Readable } from 'node:stream';
import { z } from 'zod';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { AppError, permissionAtLeast, type AuthSubject, type TokenScope } from '@lightgit/shared';
import { parseReceiveCommands, serviceAdvertisement, sidebandError } from '@lightgit/git-core';
import type { User } from '@lightgit/db';
import { parseBasicAuth } from '../../plugins/auth.js';
import { moduleLogger } from '../../lib/logger.js';
import { safeEqual } from '../../lib/crypto.js';
import type { HookRequest } from '../../services/push.js';
import type { RepoWithOwner } from '../../services/repos.js';
import { OID_RE } from '../../services/lfs.js';

type Service = 'git-upload-pack' | 'git-receive-pack';

const LFS_MEDIA = 'application/vnd.git-lfs+json';

interface GitAuth {
  subject: AuthSubject;
  user: User | null;
}

export async function gitHttpRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const log = moduleLogger(ctx.logger, 'git-http');
  const rl = ctx.config.security.rate_limit;
  const gitLimit = { rateLimit: { max: rl.git_max, timeWindow: rl.git_window, keyGenerator: (r: FastifyRequest) => `git:${r.ip}` } };

  // Git sends request bodies with these content types; keep them as raw streams
  for (const type of [
    'application/x-git-upload-pack-request',
    'application/x-git-receive-pack-request',
    'application/octet-stream',
  ]) {
    if (!app.hasContentTypeParser(type)) {
      app.addContentTypeParser(type, (_req, payload, done) => done(null, payload));
    }
  }
  if (!app.hasContentTypeParser(LFS_MEDIA)) {
    app.addContentTypeParser(LFS_MEDIA, { parseAs: 'string', bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => {
      try {
        done(null, JSON.parse(body as string));
      } catch (err) {
        done(err as Error, undefined);
      }
    });
  }

  /* ------------------------------ helpers ------------------------------- */

  function challenge(reply: FastifyReply, message = 'Authentication required'): FastifyReply {
    return reply
      .status(401)
      .header('www-authenticate', `Basic realm="${ctx.settings.appName}"`)
      .type('text/plain')
      .send(`${message}\n`);
  }

  /** Resolve Basic auth (PAT as password) or an LFS bearer token */
  async function authenticate(req: FastifyRequest, repo: RepoWithOwner | null, lfsAction?: 'download' | 'upload'): Promise<GitAuth | null> {
    const header = req.headers.authorization;
    if (!header) return { subject: { kind: 'anonymous' }, user: null };
    if (header.startsWith('Bearer ') && repo && lfsAction) {
      // Short-lived LFS token issued by the batch API (or by the SSH git-lfs-authenticate)
      const payload = ctx.purposeJwt.verify(header.slice(7).trim(), 'lfs');
      if (payload && payload.repo === repo.id && (payload.op === lfsAction || payload.op === 'upload')) {
        // Re-validate the principal on every use: revoked keys/tokens/accounts stop working immediately
        if (payload.deployKeyId) {
          const key = await ctx.prisma.deployKey.findFirst({ where: { id: String(payload.deployKeyId), repoId: repo.id } });
          if (!key) return null;
          return { subject: { kind: 'deployKey', repoId: repo.id, keyId: key.id, writable: key.writable }, user: null };
        }
        const user = payload.sub ? await ctx.prisma.user.findUnique({ where: { id: payload.sub } }) : null;
        if (!user || !user.isActive || user.deletedAt) return null;
        if (payload.tokenId) {
          const resolved = await ctx.prisma.accessToken.findUnique({ where: { id: String(payload.tokenId) } });
          if (!resolved || resolved.revokedAt || (resolved.expiresAt && resolved.expiresAt < new Date())) return null;
          const scopes = resolved.scopes.split(',').filter(Boolean) as TokenScope[];
          return { subject: { kind: 'token', userId: user.id, isAdmin: user.isAdmin, tokenId: resolved.id, scopes }, user };
        }
        return { subject: { kind: 'user', userId: user.id, isAdmin: user.isAdmin, via: 'basic' }, user };
      }
      return null;
    }
    const basic = parseBasicAuth(header);
    if (!basic) return null;
    // Actions job token: read-only access to the repository of the running job
    if (repo && basic.password.split('.').length === 3) {
      const payload = ctx.purposeJwt.verify(basic.password, 'actions_checkout');
      if (payload && payload.repo === repo.id && !lfsAction) {
        const job = await ctx.prisma.actionJob.findUnique({ where: { id: payload.sub }, select: { status: true } });
        if (job && job.status === 'in_progress') return { subject: { kind: 'runner', runnerId: payload.sub }, user: null };
      }
    }
    const resolved = await ctx.services.auth.resolveBasicAuth(basic.username, basic.password, req.ip);
    if (!resolved) {
      log.warn({ ip: req.ip, username: basic.username.slice(0, 64) }, 'git HTTP authentication failed');
      return null;
    }
    return resolved;
  }

  async function findRepo(owner: string, name: string): Promise<{ repo: RepoWithOwner; wiki: boolean } | null> {
    const wiki = /\.wiki(\.git)?$/i.test(name);
    const base = name.replace(/\.git$/i, '').replace(/\.wiki$/i, '');
    const repo = await ctx.services.repos.find(owner, base);
    return repo ? { repo, wiki } : null;
  }

  /** Authorise access; sends the response and returns null on failure */
  async function authorise(req: FastifyRequest, reply: FastifyReply, owner: string, name: string, write: boolean) {
    const found = await findRepo(owner, name);
    const auth = await authenticate(req, found?.repo ?? null);
    if (!auth) {
      challenge(reply, 'Invalid credentials. Use a personal access token as the password.');
      return null;
    }
    if (!found) {
      // Do not leak existence of private repos to anonymous users
      if (auth.subject.kind === 'anonymous') challenge(reply);
      else reply.status(404).type('text/plain').send('Repository not found\n');
      return null;
    }
    const { repo, wiki } = found;
    const unit = wiki ? 'wiki' : 'code';
    const perm = await ctx.services.perms.repoPermission(auth.subject, repo);
    const level = perm.units[unit];
    const need = write ? 'write' : 'read';
    if (!permissionAtLeast(level, need)) {
      if (auth.subject.kind === 'anonymous') {
        challenge(reply);
        return null;
      }
      if (!permissionAtLeast(perm.level, 'read')) {
        reply.status(404).type('text/plain').send('Repository not found\n');
        return null;
      }
      const why = repo.isArchived && write ? 'This repository is archived and read-only' : repo.isMirror && write ? 'This repository is a mirror and cannot be pushed to' : `You do not have ${need} access to this repository`;
      reply.status(403).type('text/plain').send(`${why}\n`);
      return null;
    }
    if (wiki) await ctx.services.git.storage.ensureWiki(repo.relPath);
    if (auth.subject.kind === 'token' && auth.user && !auth.user.isActive) {
      reply.status(403).send('Account disabled\n');
      return null;
    }
    return { repo, wiki, auth };
  }

  /** Decompress the request body if the client used gzip (git does for large fetch negotiations) */
  function protocolEnv(req: FastifyRequest): Record<string, string> {
    const proto = req.headers['git-protocol'];
    return typeof proto === 'string' && /^[a-z0-9=:,.\-]+$/i.test(proto) ? { GIT_PROTOCOL: proto } : {};
  }

  function pipeService(child: ChildProcess, reply: FastifyReply, service: Service, meta: Record<string, unknown>) {
    const started = Date.now();
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < 8192) stderr += d.toString();
    });
    child.on('close', (code) => {
      const level = code === 0 ? 'info' : 'warn';
      log[level]({ ...meta, service, code, durationMs: Date.now() - started, ...(code !== 0 && stderr ? { stderr: stderr.trim().slice(0, 1000) } : {}) }, `${service} ${meta.repo} finished (${code})`);
    });
    void reply
      .header('content-type', `application/x-${service}-result`)
      .header('cache-control', 'no-cache, max-age=0, must-revalidate')
      .header('expires', 'Fri, 01 Jan 1980 00:00:00 GMT');
    return reply.send(child.stdout);
  }

  /* --------------------------- smart HTTP routes ------------------------ */

  const params = z.object({ owner: z.string(), repo: z.string() });

  const infoRefs = async (req: FastifyRequest<{ Params: { owner: string; repo: string }; Querystring: { service?: string } }>, reply: FastifyReply) => {
    const service = req.query.service;
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
      return reply.status(403).type('text/plain').send('Dumb HTTP protocol is not supported; please upgrade git.\n');
    }
    const ok = await authorise(req, reply, req.params.owner, req.params.repo, service === 'git-receive-pack');
    if (!ok) return reply;
    const dir = ok.wiki ? ctx.services.git.storage.wikiPathOf(ok.repo.relPath) : ctx.services.git.storage.pathOf(ok.repo.relPath);
    const env = protocolEnv(req);
    const child = ctx.services.git.runner.spawn([service.slice(4), '--stateless-rpc', '--advertise-refs', dir], { env, timeoutMs: 60_000 });
    child.stdin?.end();
    void reply
      .header('content-type', `application/x-${service}-advertisement`)
      .header('cache-control', 'no-cache, max-age=0, must-revalidate')
      .header('expires', 'Fri, 01 Jan 1980 00:00:00 GMT');
    // Protocol v2 responses carry their own capability advertisement
    const isV2 = (env.GIT_PROTOCOL ?? '').includes('version=2');
    const prefix = isV2 ? null : serviceAdvertisement(service);
    const out = new Transform({
      transform(chunk, _e, cb) {
        cb(null, chunk);
      },
    });
    if (prefix) out.write(prefix);
    child.stdout?.pipe(out);
    child.on('close', (code) => {
      if (code !== 0) log.warn({ repo: ok.repo.relPath, service, code }, 'advertise-refs failed');
    });
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    });
    return reply.send(out);
  };

  const rpc = (service: Service) => async (req: FastifyRequest<{ Params: { owner: string; repo: string } }>, reply: FastifyReply) => {
    const write = service === 'git-receive-pack';
    const ok = await authorise(req, reply, req.params.owner, req.params.repo, write);
    if (!ok) return reply;
    const { repo, wiki, auth } = ok;
    const dir = wiki ? ctx.services.git.storage.wikiPathOf(repo.relPath) : ctx.services.git.storage.pathOf(repo.relPath);
    const user = auth.user;
    const env: Record<string, string> = { ...protocolEnv(req) };
    const meta = { repo: `${repo.owner.username}/${repo.name}${wiki ? '.wiki' : ''}`, user: user?.username ?? 'anonymous', ip: req.ip };

    const stages: Array<NodeJS.ReadableStream | NodeJS.ReadWriteStream> = [(req.body as Readable | undefined) ?? req.raw];
    if (req.headers['content-encoding'] === 'gzip') stages.push(createGunzip());

    if (write) {
      Object.assign(
        env,
        ctx.services.git.hookEnv({
          repoId: repo.id,
          userId: user?.id ?? null,
          username: user?.username ?? (auth.subject.kind === 'deployKey' ? 'deploy-key' : 'anonymous'),
          deployKeyId: auth.subject.kind === 'deployKey' ? auth.subject.keyId : null,
          protocol: 'http',
          ip: req.ip,
          ...(wiki ? { wiki: true } : {}),
        }),
      );
      const max = ctx.config.git.max_push_size;
      const declared = Number(req.headers['content-length'] ?? 0);
      if (max > 0 && declared > max) {
        log.warn({ ...meta, size: declared, max }, 'push rejected: exceeds max_push_size');
        void reply.header('content-type', 'application/x-git-receive-pack-result');
        return reply.send(Buffer.concat([sidebandError(`LightGit: push exceeds the maximum size of ${Math.round(max / 1048576)} MiB`), Buffer.from('0000')]));
      }
      // Pre-flight: log the ref updates of this push (authoritative checks run in pre-receive)
      stages.push(peekCommands((cmds) => log.debug({ ...meta, refs: cmds.map((c) => c.ref) }, 'receive-pack commands')));
    }

    // receive.maxInputSize makes git itself abort oversized packs (chunked uploads included)
    const sizeArgs = write && ctx.config.git.max_push_size > 0 ? ['-c', `receive.maxInputSize=${ctx.config.git.max_push_size}`] : [];
    const child = ctx.services.git.runner.spawn([...sizeArgs, service.slice(4), '--stateless-rpc', dir], { env, timeoutMs: ctx.config.git.timeout * 5 });
    child.stdin?.on('error', () => undefined);
    // pipeline() propagates errors from every stage (gzip, client abort) and tears all of them down
    pipeline([...stages, child.stdin!] as Array<NodeJS.ReadableStream | NodeJS.WritableStream | NodeJS.ReadWriteStream>, (err: NodeJS.ErrnoException | null) => {
      if (err) {
        log.warn({ ...meta, err: err.message }, 'request body aborted');
        child.kill('SIGTERM');
      }
    });
    // Client went away before git finished: stop git instead of letting it wait for its timeout
    reply.raw.on('close', () => {
      // writableFinished: the full response was delivered; anything else is a client abort
      if (!reply.raw.writableFinished && child.exitCode === null && child.signalCode === null) {
        log.info(meta, `${service} client disconnected, terminating git`);
        child.kill('SIGTERM');
      }
    });
    if (write && auth.subject.kind === 'deployKey') {
      void ctx.prisma.deployKey.update({ where: { id: auth.subject.keyId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    }
    return pipeService(child, reply, service, meta);
  };

  const prefixes = ['/:owner/:repo'];
  for (const prefix of prefixes) {
    app.get(`${prefix}/info/refs`, { schema: { hide: true, params, querystring: z.object({ service: z.string().optional() }) }, config: { ...gitLimit, skipCsrf: true, selfAuth: true } }, infoRefs);
    app.post(`${prefix}/git-upload-pack`, { schema: { hide: true, params }, config: { ...gitLimit, skipCsrf: true, selfAuth: true }, bodyLimit: 1024 * 1024 * 1024 }, rpc('git-upload-pack'));
    app.post(`${prefix}/git-receive-pack`, { schema: { hide: true, params }, config: { ...gitLimit, skipCsrf: true, selfAuth: true }, bodyLimit: Number.MAX_SAFE_INTEGER }, rpc('git-receive-pack'));
    app.get(`${prefix}/HEAD`, { schema: { hide: true, params }, config: { skipCsrf: true, selfAuth: true } }, async (_req, reply) =>
      reply.status(403).type('text/plain').send('Dumb HTTP protocol is not supported; please upgrade git.\n'),
    );
  }

  /* -------------------------------- LFS --------------------------------- */

  function lfsError(reply: FastifyReply, status: number, message: string) {
    return reply.status(status).type(LFS_MEDIA).send({ message, documentation_url: `${ctx.config.server.base_url}/api/docs` });
  }

  async function lfsAuthorise(req: FastifyRequest, reply: FastifyReply, owner: string, name: string, op: 'download' | 'upload') {
    if (!ctx.config.lfs.enabled) {
      lfsError(reply, 501, 'Git LFS is disabled on this server');
      return null;
    }
    const found = await findRepo(owner, name);
    if (!found || found.wiki) {
      lfsError(reply, 404, 'Repository not found');
      return null;
    }
    const auth = await authenticate(req, found.repo, op);
    if (!auth) {
      reply.header('www-authenticate', `Basic realm="${ctx.settings.appName}"`);
      lfsError(reply, 401, 'Invalid credentials');
      return null;
    }
    const perm = await ctx.services.perms.repoPermission(auth.subject, found.repo);
    const need = op === 'upload' ? 'write' : 'read';
    if (!permissionAtLeast(perm.units.code, need)) {
      if (auth.subject.kind === 'anonymous') {
        reply.header('www-authenticate', `Basic realm="${ctx.settings.appName}"`);
        lfsError(reply, 401, 'Authentication required');
      } else if (!permissionAtLeast(perm.level, 'read')) lfsError(reply, 404, 'Repository not found');
      else lfsError(reply, 403, `You do not have ${need} access to this repository`);
      return null;
    }
    return { repo: found.repo, auth, perm };
  }

  const lfsBase = (repo: RepoWithOwner) => `${ctx.config.server.base_url}/${repo.owner.username}/${repo.name}.git/info/lfs`;

  const batchBody = z.object({
    operation: z.enum(['download', 'upload']),
    transfers: z.array(z.string()).optional(),
    ref: z.object({ name: z.string() }).optional(),
    objects: z.array(z.object({ oid: z.string(), size: z.number().int().min(0) })).max(10000),
    hash_algo: z.string().optional(),
  });

  app.post(
    '/:owner/:repo/info/lfs/objects/batch',
    { schema: { hide: true, params }, config: { ...gitLimit, skipCsrf: true, selfAuth: true } },
    async (req, reply) => {
      const parsed = batchBody.safeParse(req.body);
      if (!parsed.success) return lfsError(reply, 422, 'Invalid batch request');
      const body = parsed.data;
      if (body.hash_algo && body.hash_algo !== 'sha256') return lfsError(reply, 409, 'Only sha256 is supported');
      const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, body.operation);
      if (!ok) return reply;
      const { repo, auth } = ok;
      const ttl = ctx.config.lfs.token_ttl;
      const token = ctx.purposeJwt.sign(
        {
          sub: auth.user?.id ?? 'deploy',
          typ: 'lfs',
          repo: repo.id,
          op: body.operation,
          ...(auth.subject.kind === 'deployKey' ? { deployKeyId: auth.subject.keyId } : {}),
          ...(auth.subject.kind === 'token' ? { tokenId: auth.subject.tokenId } : {}),
        },
        ttl,
      );
      const header = { Authorization: `Bearer ${token}` };
      const expiresIn = Math.floor(ttl / 1000);
      const max = ctx.config.lfs.max_file_size;

      const objects = await Promise.all(
        body.objects.map(async (o) => {
          if (!OID_RE.test(o.oid)) return { oid: o.oid, size: o.size, error: { code: 422, message: 'Invalid object id' } };
          const existing = await ctx.services.lfs.hasObject(repo.id, o.oid);
          if (body.operation === 'download') {
            if (!existing) return { oid: o.oid, size: o.size, error: { code: 404, message: 'Object does not exist' } };
            return {
              oid: o.oid,
              size: existing.size,
              authenticated: true,
              actions: { download: { href: `${lfsBase(repo)}/objects/${o.oid}`, header, expires_in: expiresIn } },
            };
          }
          if (o.size > max) return { oid: o.oid, size: o.size, error: { code: 422, message: `Object exceeds the maximum size of ${max} bytes` } };
          if (existing && existing.size === o.size) return { oid: o.oid, size: o.size, authenticated: true };
          return {
            oid: o.oid,
            size: o.size,
            authenticated: true,
            actions: {
              upload: { href: `${lfsBase(repo)}/objects/${o.oid}`, header, expires_in: expiresIn },
              verify: { href: `${lfsBase(repo)}/verify`, header, expires_in: expiresIn },
            },
          };
        }),
      );
      log.info({ repo: `${repo.owner.username}/${repo.name}`, op: body.operation, objects: body.objects.length, user: auth.user?.username }, `LFS batch ${body.operation}`);
      return reply.type(LFS_MEDIA).send({ transfer: 'basic', objects, hash_algo: 'sha256' });
    },
  );

  app.put(
    '/:owner/:repo/info/lfs/objects/:oid',
    { schema: { hide: true, params: params.extend({ oid: z.string() }) }, config: { skipCsrf: true, selfAuth: true }, bodyLimit: Number.MAX_SAFE_INTEGER },
    async (req, reply) => {
      const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'upload');
      if (!ok) return reply;
      const size = Number(req.headers['content-length'] ?? -1);
      if (!(size >= 0)) return lfsError(reply, 411, 'Content-Length is required');
      try {
        await ctx.services.lfs.upload(ok.repo.id, req.params.oid, size, (req.body as Readable | undefined) ?? req.raw);
      } catch (err) {
        const e = err instanceof AppError ? err : AppError.internal('LFS upload failed');
        return lfsError(reply, e.statusCode, e.message);
      }
      return reply.status(200).send();
    },
  );

  app.get(
    '/:owner/:repo/info/lfs/objects/:oid',
    { schema: { hide: true, params: params.extend({ oid: z.string() }) }, config: { skipCsrf: true, selfAuth: true } },
    async (req, reply) => {
      const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'download');
      if (!ok) return reply;
      if (!OID_RE.test(req.params.oid)) return lfsError(reply, 422, 'Invalid object id');
      const obj = await ctx.services.lfs.hasObject(ok.repo.id, req.params.oid);
      if (!obj) return lfsError(reply, 404, 'Object does not exist');
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ''));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Math.min(Number(range[2]), obj.size - 1) : obj.size - 1;
        if (start > end) return reply.status(416).header('content-range', `bytes */${obj.size}`).send();
        void reply.status(206).header('content-range', `bytes ${start}-${end}/${obj.size}`).header('content-length', String(end - start + 1));
        return reply.type('application/octet-stream').send(ctx.services.lfs.download(req.params.oid, { start, end }));
      }
      void reply.header('content-length', String(obj.size)).header('accept-ranges', 'bytes');
      return reply.type('application/octet-stream').send(ctx.services.lfs.download(req.params.oid));
    },
  );

  app.post(
    '/:owner/:repo/info/lfs/verify',
    { schema: { hide: true, params }, config: { skipCsrf: true, selfAuth: true } },
    async (req, reply) => {
      const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'upload');
      if (!ok) return reply;
      const body = z.object({ oid: z.string(), size: z.number().int() }).safeParse(req.body);
      if (!body.success) return lfsError(reply, 422, 'Invalid verify request');
      const obj = await ctx.services.lfs.hasObject(ok.repo.id, body.data.oid);
      if (!obj) return lfsError(reply, 404, 'Object does not exist');
      if (obj.size !== body.data.size) return lfsError(reply, 422, 'Object size mismatch');
      return reply.type(LFS_MEDIA).send({});
    },
  );

  /* ----------------------------- LFS locks ------------------------------ */

  app.post('/:owner/:repo/info/lfs/locks', { schema: { hide: true, params }, config: { skipCsrf: true, selfAuth: true } }, async (req, reply) => {
    const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'upload');
    if (!ok) return reply;
    if (!ok.auth.user) return lfsError(reply, 403, 'Locks require a user account');
    const body = z.object({ path: z.string().min(1).max(4096), ref: z.object({ name: z.string() }).optional() }).safeParse(req.body);
    if (!body.success) return lfsError(reply, 422, 'Invalid lock request');
    const res = await ctx.services.lfs.createLock(ok.repo.id, body.data.path, ok.auth.user);
    if (res.conflict) return reply.status(409).type(LFS_MEDIA).send({ lock: res.lock, message: 'already created lock' });
    return reply.status(201).type(LFS_MEDIA).send({ lock: res.lock });
  });

  app.get(
    '/:owner/:repo/info/lfs/locks',
    { schema: { hide: true, params, querystring: z.object({ path: z.string().optional(), id: z.string().optional(), cursor: z.string().optional(), limit: z.coerce.number().int().optional() }) }, config: { skipCsrf: true, selfAuth: true } },
    async (req, reply) => {
      const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'download');
      if (!ok) return reply;
      const res = await ctx.services.lfs.listLocks(ok.repo.id, req.query);
      return reply.type(LFS_MEDIA).send({ locks: res.locks, next_cursor: res.next_cursor });
    },
  );

  app.post('/:owner/:repo/info/lfs/locks/verify', { schema: { hide: true, params }, config: { skipCsrf: true, selfAuth: true } }, async (req, reply) => {
    const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'upload');
    if (!ok) return reply;
    if (!ok.auth.user) return lfsError(reply, 403, 'Locks require a user account');
    const body = (req.body ?? {}) as { cursor?: string; limit?: number };
    const res = await ctx.services.lfs.listLocks(ok.repo.id, { cursor: body.cursor, limit: body.limit });
    const ours = res.locks.filter((_l, i) => res.ownerIds[i] === ok.auth.user?.id);
    const theirs = res.locks.filter((_l, i) => res.ownerIds[i] !== ok.auth.user?.id);
    return reply.type(LFS_MEDIA).send({ ours, theirs, next_cursor: res.next_cursor });
  });

  app.post(
    '/:owner/:repo/info/lfs/locks/:id/unlock',
    { schema: { hide: true, params: params.extend({ id: z.string() }) }, config: { skipCsrf: true, selfAuth: true } },
    async (req, reply) => {
      const ok = await lfsAuthorise(req, reply, req.params.owner, req.params.repo, 'upload');
      if (!ok) return reply;
      if (!ok.auth.user) return lfsError(reply, 403, 'Locks require a user account');
      const force = Boolean((req.body as { force?: boolean } | undefined)?.force);
      try {
        const lock = await ctx.services.lfs.unlock(ok.repo.id, req.params.id, ok.auth.user, force, permissionAtLeast(ok.perm.level, 'admin'));
        return reply.type(LFS_MEDIA).send({ lock });
      } catch (err) {
        const e = err instanceof AppError ? err : AppError.internal();
        return lfsError(reply, e.statusCode, e.message);
      }
    },
  );

  /* ------------------------------ hooks --------------------------------- */

  const hookLog = moduleLogger(ctx.logger, 'hooks');
  app.post(
    '/internal/hooks/:hook',
    { schema: { hide: true, params: z.object({ hook: z.enum(['pre-receive', 'post-receive']) }) }, config: { skipCsrf: true, selfAuth: true } },
    async (req, reply) => {
      // Hooks run on the same host (or container) as the API; the shared secret is the authority
      const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
      // When internal_url targets loopback (the default), hook calls can only come from this host
      const internalIsLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(ctx.config.server.internal_url);
      if (!loopback && internalIsLoopback) {
        hookLog.warn({ ip: req.socket.remoteAddress }, 'internal hook call from a non-loopback address rejected');
        return reply.status(403).send({ allow: false, error: 'forbidden' });
      }
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!safeEqual(token, ctx.internalToken)) {
        hookLog.warn({ ip: req.socket.remoteAddress, loopback }, 'internal hook call with invalid token');
        return reply.status(403).send({ allow: false, error: 'forbidden' });
      }
      const body = req.body as HookRequest;
      if (!body?.context?.repoId || !Array.isArray(body.updates)) return reply.status(400).send({ allow: false, error: 'bad hook payload' });
      if (req.params.hook === 'pre-receive') return ctx.services.push.preReceive(body);
      // post-receive work is done asynchronously; the pusher gets the hint lines immediately
      const decision = await ctx.services.push.postReceive(body).catch((err) => {
        hookLog.error({ err, repoId: body.context.repoId }, 'post-receive processing failed');
        return { allow: true, messages: [] };
      });
      return decision;
    },
  );

}

/**
 * Observe the receive-pack command list without consuming the stream. Only
 * the first 64 KiB are inspected; parsing stops as soon as the flush packet
 * ending the command list has been seen.
 */
function peekCommands(onCommands: (cmds: Array<{ ref: string }>) => void): Transform {
  const LIMIT = 64 * 1024;
  let chunks: Buffer[] | null = [];
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      if (chunks) {
        chunks.push(chunk);
        size += chunk.length;
        const parsed = parseReceiveCommands(Buffer.concat(chunks, Math.min(size, LIMIT)));
        if (parsed) {
          onCommands(parsed.commands);
          chunks = null;
        } else if (size >= LIMIT) chunks = null;
      }
      cb(null, chunk);
    },
  });
}
