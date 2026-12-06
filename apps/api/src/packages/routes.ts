/**
 * Package registry protocols (mounted at the site root under /api/packages):
 *
 *   Generic
 *     PUT    /api/packages/:owner/generic/:name/:version/:file    upload (raw body)
 *     GET    /api/packages/:owner/generic/:name/:version/:file    download
 *     DELETE /api/packages/:owner/generic/:name/:version[/:file]  delete version / file
 *
 *   npm (registry: http://host/api/packages/:owner/npm/)
 *     PUT    /:pkg                    npm publish (incl. dist-tags)
 *     GET    /:pkg                    packument (all versions)
 *     GET    /:pkg/-/:file.tgz        tarball
 *     GET    /-/package/:pkg/dist-tags          list tags
 *     PUT    /-/package/:pkg/dist-tags/:tag     add tag
 *     DELETE /-/package/:pkg/dist-tags/:tag     remove tag
 *     DELETE /:pkg/-/:file/-rev/:rev  unpublish version
 *     GET    /-/whoami                current user
 *     PUT    /-/user/org.couchdb.user::name     npm login (username + PAT as password)
 *   Authentication: "Authorization: Bearer <PAT>" (npm authToken) or Basic.
 *
 * Plus the JSON API for the UI under /api/v1/packages/...
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Package, PackageVersion, User } from '@lightgit/db';
import { AppError, PACKAGE_TYPES, paginationSchema, safeJsonParse, type PackageType } from '@lightgit/shared';
import { requireUser } from '../plugins/auth.js';
import { serializeUserBrief } from '../serializers.js';
import { findOwner, pageArgs, sendPage } from '../modules/util.js';
import { moduleLogger } from '../lib/logger.js';

const NPM_JSON = 'application/json';

function npmName(raw: string): string {
  // "@scope%2fname", "@scope/name" or "name"
  return decodeURIComponent(raw);
}

export async function packageProtocolRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const svc = ctx.services.packages;
  const log = moduleLogger(ctx.logger, 'packages');

  // This plugin is encapsulated (not fastify-plugin wrapped), so these parsers only
  // apply to the package protocol routes: generic uploads stream through untouched
  app.removeContentTypeParser(['application/octet-stream']);
  app.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
  app.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: Math.ceil(ctx.config.packages.max_file_size * 1.4) + 1024 * 1024 }, (_req, body, done) => {
    try {
      done(null, body === '' ? {} : JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const cfg = { skipCsrf: true } as const;

  const requireActor = (req: FastifyRequest): User => {
    if (!req.user) throw AppError.unauthorized('Authentication required: use a personal access token');
    return req.user;
  };

  async function ownerFor(name: string) {
    return findOwner(ctx, name);
  }

  /* ------------------------------- generic ------------------------------- */

  const genericParams = z.object({ owner: z.string(), name: z.string().max(214), version: z.string().max(128), file: z.string().max(255) });

  app.put('/api/packages/:owner/generic/:name/:version/:file', { schema: { hide: true, params: genericParams }, config: cfg, bodyLimit: Number.MAX_SAFE_INTEGER }, async (req, reply) => {
    if (!svc.enabled('generic')) throw AppError.notFound('The generic registry is disabled');
    const actor = requireActor(req);
    const owner = await ownerFor(req.params.owner);
    const pkg = await svc.findPackage(owner.id, 'generic', req.params.name);
    if (!(await svc.canWrite(req.auth, owner, pkg))) throw AppError.forbidden('You cannot publish packages for this owner');
    const sha256 = typeof req.headers['x-checksum-sha256'] === 'string' ? req.headers['x-checksum-sha256'] : undefined;
    const blob = await svc.storeBlob((req.body as Readable | undefined) ?? req.raw, sha256 ? { sha256 } : undefined);
    const res = await svc.publish({ owner, actor, type: 'generic', name: req.params.name, version: req.params.version, filename: req.params.file, blob, contentType: String(req.headers['content-type'] ?? 'application/octet-stream'), appendToVersion: true, repoName: typeof req.headers['x-repository'] === 'string' ? req.headers['x-repository'] : undefined });
    return reply.status(201).send({ id: res.file.id, name: res.file.name, size: Number(res.file.size), sha256: res.file.sha256 });
  });

  app.get('/api/packages/:owner/generic/:name/:version/:file', { schema: { hide: true, params: genericParams }, config: cfg }, async (req, reply) => {
    const owner = await ownerFor(req.params.owner);
    const pkg = await svc.findPackage(owner.id, 'generic', req.params.name);
    if (!pkg || !(await svc.canRead(req.auth, owner, pkg))) throw AppError.notFound('Package not found');
    const version = await ctx.prisma.packageVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: req.params.version } } });
    const file = version ? await ctx.prisma.packageFile.findUnique({ where: { versionId_name: { versionId: version.id, name: req.params.file } } }) : null;
    if (!version || !file) throw AppError.notFound('Package file not found');
    await svc.countDownload(pkg, version, file);
    void reply
      .type(file.contentType || 'application/octet-stream')
      .header('content-length', String(file.size))
      .header('content-disposition', `attachment; filename="${encodeURIComponent(file.name)}"`)
      .header('x-checksum-sha256', file.sha256);
    return reply.send(svc.openBlob(file));
  });

  app.delete('/api/packages/:owner/generic/:name/:version', { schema: { hide: true, params: genericParams.omit({ file: true }) }, config: cfg }, async (req) => {
    const actor = requireActor(req);
    const owner = await ownerFor(req.params.owner);
    const pkg = await svc.findPackage(owner.id, 'generic', req.params.name);
    if (!pkg || !(await svc.canWrite(req.auth, owner, pkg))) throw AppError.notFound('Package not found');
    const version = await ctx.prisma.packageVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: req.params.version } } });
    if (!version) throw AppError.notFound('Version not found');
    await svc.deleteVersion(pkg, version, actor);
    return { ok: true };
  });

  /* --------------------------------- npm --------------------------------- */

  const base = '/api/packages/:owner/npm';
  const npmEnabled = () => {
    if (!svc.enabled('npm')) throw AppError.notFound('The npm registry is disabled');
  };

  const npmErr = (reply: FastifyReply, status: number, error: string) => reply.status(status).type(NPM_JSON).send({ error });

  function tarballUrl(owner: string, name: string, file: string) {
    return `${ctx.config.server.base_url}/api/packages/${owner}/npm/${name.replace('/', '%2f')}/-/${file}`;
  }

  async function packument(owner: User, pkg: Package) {
    const versions = await ctx.prisma.packageVersion.findMany({ where: { packageId: pkg.id }, include: { files: true }, orderBy: { createdAt: 'asc' } });
    const tags = safeJsonParse<Record<string, string>>(pkg.distTagsJson, {});
    const out: Record<string, unknown> = {};
    const time: Record<string, string> = { created: pkg.createdAt.toISOString(), modified: pkg.updatedAt.toISOString() };
    for (const v of versions) {
      const meta = safeJsonParse<Record<string, unknown>>(v.metadataJson, {});
      const file = v.files[0];
      if (!file) continue;
      out[v.version] = {
        ...meta,
        name: pkg.name,
        version: v.version,
        dist: { ...(meta.dist as Record<string, unknown> | undefined), tarball: tarballUrl(owner.username, pkg.name, file.name), shasum: (meta.dist as Record<string, string> | undefined)?.shasum, integrity: `sha512-${file.sha512}` },
      };
      time[v.version] = v.createdAt.toISOString();
    }
    if (!tags.latest && versions.length) tags.latest = versions[versions.length - 1]!.version;
    return { _id: pkg.name, name: pkg.name, description: pkg.description, 'dist-tags': tags, versions: out, time };
  }

  async function loadNpm(req: FastifyRequest, ownerName: string, rawName: string, write = false) {
    npmEnabled();
    const owner = await ownerFor(ownerName);
    const name = npmName(rawName);
    const pkg = await svc.findPackage(owner.id, 'npm', name);
    const allowed = write ? await svc.canWrite(req.auth, owner, pkg) : pkg ? await svc.canRead(req.auth, owner, pkg) : false;
    return { owner, name, pkg, allowed };
  }

  // npm login: username + PAT as password -> token is the PAT
  app.put(`${base}/-/user/:id`, { schema: { hide: true, params: z.object({ owner: z.string(), id: z.string() }) }, config: { ...cfg, selfAuth: true } }, async (req, reply) => {
    npmEnabled();
    const body = (req.body ?? {}) as { name?: string; password?: string };
    if (!body.name || !body.password) return npmErr(reply, 400, 'name and password are required');
    const resolved = await ctx.services.auth.resolveAccessToken(body.password, req.ip);
    if (!resolved || resolved.user.usernameLower !== body.name.toLowerCase()) return npmErr(reply, 401, 'Use your username and a personal access token (package:write) as password');
    return reply.status(201).type(NPM_JSON).send({ ok: true, id: `org.couchdb.user:${body.name}`, token: body.password });
  });

  app.get(`${base}/-/whoami`, { schema: { hide: true, params: z.object({ owner: z.string() }) }, config: cfg }, async (req, reply) => {
    if (!req.user) return npmErr(reply, 401, 'not authenticated');
    return { username: req.user.username };
  });

  const distTagParams = z.object({ owner: z.string(), pkg: z.string(), tag: z.string().max(100) });

  app.get(`${base}/-/package/:pkg/dist-tags`, { schema: { hide: true, params: distTagParams.omit({ tag: true }) }, config: cfg }, async (req, reply) => {
    const { pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg);
    if (!pkg || !allowed) return npmErr(reply, 404, 'not found');
    return safeJsonParse(pkg.distTagsJson, {});
  });

  app.put(`${base}/-/package/:pkg/dist-tags/:tag`, { schema: { hide: true, params: distTagParams }, config: cfg }, async (req, reply) => {
    requireActor(req);
    const { pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg, true);
    if (!pkg || !allowed) return npmErr(reply, pkg ? 403 : 404, pkg ? 'forbidden' : 'not found');
    // npm sends the version as a JSON string body ("1.2.3"); accept a bare string too
    const raw = req.body instanceof Readable || req.body === undefined ? await readText(req) : req.body;
    const v = typeof raw === 'string' ? (raw.trim().startsWith('"') ? (JSON.parse(raw) as string) : raw.trim()) : String(raw);
    if (!(await ctx.prisma.packageVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: v } } }))) return npmErr(reply, 404, `version ${v} not found`);
    const tags = { ...safeJsonParse<Record<string, string>>(pkg.distTagsJson, {}), [req.params.tag]: v };
    await ctx.prisma.package.update({ where: { id: pkg.id }, data: { distTagsJson: JSON.stringify(tags) } });
    log.info({ name: pkg.name, tag: req.params.tag, version: v }, 'npm dist-tag set');
    return { ok: true };
  });

  app.delete(`${base}/-/package/:pkg/dist-tags/:tag`, { schema: { hide: true, params: distTagParams }, config: cfg }, async (req, reply) => {
    requireActor(req);
    const { pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg, true);
    if (!pkg || !allowed) return npmErr(reply, pkg ? 403 : 404, pkg ? 'forbidden' : 'not found');
    if (req.params.tag === 'latest') return npmErr(reply, 400, 'the latest tag cannot be removed');
    const tags = safeJsonParse<Record<string, string>>(pkg.distTagsJson, {});
    delete tags[req.params.tag];
    await ctx.prisma.package.update({ where: { id: pkg.id }, data: { distTagsJson: JSON.stringify(tags) } });
    return { ok: true };
  });

  app.get(`${base}/:pkg`, { schema: { hide: true, params: z.object({ owner: z.string(), pkg: z.string() }) }, config: cfg }, async (req, reply) => {
    const { owner, pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg);
    if (!pkg || !allowed) return npmErr(reply, 404, 'not found');
    return reply.type(NPM_JSON).send(await packument(owner, pkg));
  });
  // Scoped packages arrive as /@scope/name too
  app.get(`${base}/@:scope/:pkg`, { schema: { hide: true, params: z.object({ owner: z.string(), scope: z.string(), pkg: z.string() }) }, config: cfg }, async (req, reply) => {
    const { owner, pkg, allowed } = await loadNpm(req, req.params.owner, `@${req.params.scope}/${req.params.pkg}`);
    if (!pkg || !allowed) return npmErr(reply, 404, 'not found');
    return reply.type(NPM_JSON).send(await packument(owner, pkg));
  });

  const sendTarball = async (req: FastifyRequest, reply: FastifyReply, ownerName: string, rawName: string, file: string) => {
    const { pkg, allowed } = await loadNpm(req, ownerName, rawName);
    if (!pkg || !allowed) return npmErr(reply, 404, 'not found');
    const pf = await ctx.prisma.packageFile.findFirst({ where: { name: file, version: { packageId: pkg.id } }, include: { version: true } });
    if (!pf) return npmErr(reply, 404, 'tarball not found');
    await svc.countDownload(pkg, pf.version, pf);
    void reply.type('application/octet-stream').header('content-length', String(pf.size));
    return reply.send(svc.openBlob(pf));
  };
  app.get(`${base}/:pkg/-/:file`, { schema: { hide: true, params: z.object({ owner: z.string(), pkg: z.string(), file: z.string() }) }, config: cfg }, (req, reply) => sendTarball(req, reply, req.params.owner, req.params.pkg, req.params.file));
  app.get(`${base}/@:scope/:pkg/-/:file`, { schema: { hide: true, params: z.object({ owner: z.string(), scope: z.string(), pkg: z.string(), file: z.string() }) }, config: cfg }, (req, reply) =>
    sendTarball(req, reply, req.params.owner, `@${req.params.scope}/${req.params.pkg}`, req.params.file),
  );

  /** npm publish: JSON document with versions, dist-tags and base64 attachments */
  const publishHandler = async (req: FastifyRequest, reply: FastifyReply, ownerName: string, rawName: string) => {
    const actor = requireActor(req);
    const { owner, name, pkg, allowed } = await loadNpm(req, ownerName, rawName, true);
    if (!allowed) return npmErr(reply, 403, 'You cannot publish packages for this owner');
    const doc = (typeof req.body === 'object' && req.body && !(req.body instanceof Readable) ? req.body : JSON.parse(await readText(req))) as {
      name: string;
      description?: string;
      versions: Record<string, Record<string, unknown>>;
      'dist-tags'?: Record<string, string>;
      _attachments?: Record<string, { data: string; length?: number }>;
      repository?: { url?: string } | string;
    };
    if (doc.name !== name) return npmErr(reply, 400, 'package name in the body does not match the URL');
    const attachments = Object.entries(doc._attachments ?? {});
    if (!attachments.length) {
      // Deprecation / metadata-only update (npm deprecate)
      if (!pkg) return npmErr(reply, 404, 'not found');
      for (const [ver, meta] of Object.entries(doc.versions ?? {})) {
        const v = await ctx.prisma.packageVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: ver } } });
        if (v) await ctx.prisma.packageVersion.update({ where: { id: v.id }, data: { metadataJson: JSON.stringify(stripMeta(meta)) } });
      }
      return { ok: true };
    }
    for (const [filename, att] of attachments) {
      const version = Object.keys(doc.versions).find((v) => filename.endsWith(`-${v}.tgz`)) ?? Object.keys(doc.versions)[0];
      if (!version) return npmErr(reply, 400, 'no version in publish document');
      const meta = stripMeta(doc.versions[version] ?? {});
      const data = Buffer.from(att.data, 'base64');
      if (att.length !== undefined && att.length !== data.length) return npmErr(reply, 400, 'attachment length mismatch');
      const integrity = String((meta.dist as Record<string, string> | undefined)?.integrity ?? '');
      const shasum = String((meta.dist as Record<string, string> | undefined)?.shasum ?? '');
      const blob = await svc.storeBlob(Readable.from(data), {
        ...(integrity.startsWith('sha512-') ? { sha512: integrity.slice(7) } : {}),
        ...(shasum ? { sha1: shasum } : {}),
      });
      // npm puts "repository" inside the version manifest; older clients also at the top level
      const repoField = (meta.repository ?? doc.repository) as { url?: string } | string | undefined;
      const repoUrl = typeof repoField === 'string' ? repoField : repoField?.url ?? '';
      const repoName = /\/([^/]+?)(\.git)?\/?$/.exec(repoUrl)?.[1];
      try {
        await svc.publish({ owner, actor, type: 'npm', name, version, filename: `${name.split('/').pop()}-${version}.tgz`, blob, contentType: 'application/octet-stream', metadata: meta, description: doc.description ?? String(meta.description ?? ''), repoName });
      } catch (err) {
        if (err instanceof AppError && err.code === 'conflict') return npmErr(reply, 403, `cannot publish over the previously published version ${version}`);
        throw err;
      }
    }
    const fresh = await svc.findPackage(owner.id, 'npm', name);
    if (fresh) {
      const tags = { ...safeJsonParse<Record<string, string>>(fresh.distTagsJson, {}), ...(doc['dist-tags'] ?? {}) };
      await ctx.prisma.package.update({ where: { id: fresh.id }, data: { distTagsJson: JSON.stringify(tags) } });
    }
    return reply.status(201).type(NPM_JSON).send({ ok: true });
  };

  app.put(`${base}/:pkg`, { schema: { hide: true, params: z.object({ owner: z.string(), pkg: z.string() }) }, config: cfg, bodyLimit: Math.ceil(ctx.config.packages.max_file_size * 1.4) + 1024 * 1024 }, (req, reply) =>
    publishHandler(req, reply, req.params.owner, req.params.pkg),
  );
  app.put(`${base}/@:scope/:pkg`, { schema: { hide: true, params: z.object({ owner: z.string(), scope: z.string(), pkg: z.string() }) }, config: cfg, bodyLimit: Math.ceil(ctx.config.packages.max_file_size * 1.4) + 1024 * 1024 }, (req, reply) =>
    publishHandler(req, reply, req.params.owner, `@${req.params.scope}/${req.params.pkg}`),
  );

  /** npm unpublish <pkg>@<version>: DELETE /:pkg/-/:file/-rev/:rev */
  app.delete(`${base}/:pkg/-/:file/-rev/:rev`, { schema: { hide: true, params: z.object({ owner: z.string(), pkg: z.string(), file: z.string(), rev: z.string() }) }, config: cfg }, async (req, reply) => {
    const actor = requireActor(req);
    const { pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg, true);
    if (!pkg || !allowed) return npmErr(reply, pkg ? 403 : 404, pkg ? 'forbidden' : 'not found');
    const file = await ctx.prisma.packageFile.findFirst({ where: { name: req.params.file, version: { packageId: pkg.id } }, include: { version: true } });
    if (!file) return npmErr(reply, 404, 'not found');
    await svc.deleteVersion(pkg, file.version, actor);
    return { ok: true };
  });
  // npm unpublish first PUTs the packument without the version, then deletes the tarball
  app.put(`${base}/:pkg/-rev/:rev`, { schema: { hide: true, params: z.object({ owner: z.string(), pkg: z.string(), rev: z.string() }) }, config: cfg }, async (req, reply) => {
    requireActor(req);
    const { pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg, true);
    if (!pkg || !allowed) return npmErr(reply, pkg ? 403 : 404, pkg ? 'forbidden' : 'not found');
    const doc = req.body as { 'dist-tags'?: Record<string, string> } | undefined;
    if (doc?.['dist-tags']) await ctx.prisma.package.update({ where: { id: pkg.id }, data: { distTagsJson: JSON.stringify(doc['dist-tags']) } });
    return { ok: true };
  });
  app.delete(`${base}/:pkg/-rev/:rev`, { schema: { hide: true, params: z.object({ owner: z.string(), pkg: z.string(), rev: z.string() }) }, config: cfg }, async (req, reply) => {
    const actor = requireActor(req);
    const { pkg, allowed } = await loadNpm(req, req.params.owner, req.params.pkg, true);
    if (!pkg || !allowed) return npmErr(reply, pkg ? 403 : 404, pkg ? 'forbidden' : 'not found');
    for (const v of await ctx.prisma.packageVersion.findMany({ where: { packageId: pkg.id } })) await svc.deleteVersion(pkg, v, actor);
    return { ok: true };
  });
}

function stripMeta(meta: Record<string, unknown>): Record<string, unknown> {
  // Drop fields npm sends that should not be stored verbatim
  const { _id, _rev, readme: _readme, ...rest } = meta;
  void _id;
  void _rev;
  void _readme;
  return rest;
}

async function readText(req: FastifyRequest): Promise<string> {
  const chunks: Buffer[] = [];
  const src = (req.body as Readable | undefined) ?? req.raw;
  for await (const c of src) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return Buffer.concat(chunks).toString('utf8');
}

/* -------------------------------- JSON API -------------------------------- */

export async function packageApiRoutes(rawApp: FastifyInstance): Promise<void> {
  const app = rawApp.withTypeProvider<ZodTypeProvider>();
  const { ctx } = app;
  const svc = ctx.services.packages;

  const pkgOut = (p: Package & { owner?: User }, extra: Record<string, unknown> = {}) => ({
    id: p.id,
    type: p.type,
    name: p.name,
    description: p.description,
    isPrivate: p.isPrivate,
    numVersions: p.numVersions,
    numDownloads: p.numDownloads,
    distTags: safeJsonParse(p.distTagsJson, {}),
    owner: p.owner ? serializeUserBrief(p.owner) : undefined,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
    ...extra,
  });

  app.get(
    '/packages/:owner',
    { schema: { tags: ['packages'], summary: 'List packages of a user or organization', params: z.object({ owner: z.string() }), querystring: paginationSchema.extend({ type: z.enum(PACKAGE_TYPES).optional(), q: z.string().max(100).optional() }) } },
    async (req, reply) => {
      const owner = await findOwner(ctx, req.params.owner);
      const { skip, take, page, limit } = pageArgs(req.query);
      const canPrivate = await svc.canRead(req.auth, owner, null);
      const where = {
        ownerId: owner.id,
        ...(req.query.type ? { type: req.query.type } : {}),
        ...(req.query.q ? { nameLower: { contains: req.query.q.toLowerCase() } } : {}),
        ...(canPrivate ? {} : { isPrivate: false }),
      };
      const [rows, total] = await Promise.all([ctx.prisma.package.findMany({ where, include: { owner: true }, orderBy: { updatedAt: 'desc' }, skip, take }), ctx.prisma.package.count({ where })]);
      return sendPage(reply, rows.map((r) => pkgOut(r)), total, page, limit);
    },
  );

  app.get(
    '/packages/:owner/:type/:name',
    { schema: { tags: ['packages'], params: z.object({ owner: z.string(), type: z.enum(PACKAGE_TYPES), name: z.string() }) } },
    async (req) => {
      const owner = await findOwner(ctx, req.params.owner);
      const pkg = await svc.findPackage(owner.id, req.params.type as PackageType, decodeURIComponent(req.params.name));
      if (!pkg || !(await svc.canRead(req.auth, owner, pkg))) throw AppError.notFound('Package not found');
      const versions = await ctx.prisma.packageVersion.findMany({ where: { packageId: pkg.id }, include: { files: true }, orderBy: { createdAt: 'desc' } });
      const repo = pkg.repoId ? await ctx.services.repos.byId(pkg.repoId).catch(() => null) : null;
      const usage =
        pkg.type === 'npm'
          ? { registry: `${ctx.config.server.base_url}/api/packages/${owner.username}/npm/`, install: `npm install ${pkg.name}`, npmrc: `${pkg.name.startsWith('@') ? `${pkg.name.split('/')[0]}:` : ''}registry=${ctx.config.server.base_url}/api/packages/${owner.username}/npm/` }
          : { download: `${ctx.config.server.base_url}/api/packages/${owner.username}/generic/${pkg.name}/<version>/<file>` };
      return pkgOut({ ...pkg, owner }, {
        repository: repo ? `${repo.owner.username}/${repo.name}` : null,
        usage,
        versions: versions.map((v: PackageVersion & { files: import('@lightgit/db').PackageFile[] }) => ({
          version: v.version,
          isPrerelease: v.isPrerelease,
          numDownloads: v.numDownloads,
          createdAt: v.createdAt.toISOString(),
          metadata: safeJsonParse(v.metadataJson, {}),
          files: v.files.map((f) => ({ name: f.name, size: Number(f.size), sha256: f.sha256, numDownloads: f.numDownloads })),
        })),
      });
    },
  );

  app.delete(
    '/packages/:owner/:type/:name/versions/:version',
    { schema: { tags: ['packages'], params: z.object({ owner: z.string(), type: z.enum(PACKAGE_TYPES), name: z.string(), version: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const owner = await findOwner(ctx, req.params.owner);
      const pkg = await svc.findPackage(owner.id, req.params.type as PackageType, decodeURIComponent(req.params.name));
      if (!pkg || !(await svc.canWrite(req.auth, owner, pkg))) throw AppError.notFound('Package not found');
      const v = await ctx.prisma.packageVersion.findUnique({ where: { packageId_version: { packageId: pkg.id, version: req.params.version } } });
      if (!v) throw AppError.notFound('Version not found');
      await svc.deleteVersion(pkg, v, req.user!);
      return { ok: true };
    },
  );

  app.patch(
    '/packages/:owner/:type/:name',
    { schema: { tags: ['packages'], summary: 'Link to a repository / change visibility', params: z.object({ owner: z.string(), type: z.enum(PACKAGE_TYPES), name: z.string() }), body: z.object({ repo: z.string().nullable().optional(), isPrivate: z.boolean().optional() }) }, preHandler: requireUser },
    async (req) => {
      const owner = await findOwner(ctx, req.params.owner);
      const pkg = await svc.findPackage(owner.id, req.params.type as PackageType, decodeURIComponent(req.params.name));
      if (!pkg || !(await svc.canWrite(req.auth, owner, pkg))) throw AppError.notFound('Package not found');
      const data: Record<string, unknown> = {};
      if (req.body.repo !== undefined) {
        if (req.body.repo === null) data.repoId = null;
        else {
          const repo = await ctx.services.repos.find(owner.username, req.body.repo);
          if (!repo) throw AppError.unprocessable('Repository not found under this owner');
          data.repoId = repo.id;
        }
      }
      if (req.body.isPrivate !== undefined) data.isPrivate = req.body.isPrivate;
      return pkgOut(await ctx.prisma.package.update({ where: { id: pkg.id }, data }));
    },
  );

  app.get('/repos/:owner/:repo/packages', { schema: { tags: ['packages'], params: z.object({ owner: z.string(), repo: z.string() }) } }, async (req) => {
    const repo = await ctx.services.repos.get(req.params.owner, req.params.repo);
    await ctx.services.perms.assertRepo(req.auth, repo, 'packages', 'read');
    return (await ctx.prisma.package.findMany({ where: { repoId: repo.id }, orderBy: { updatedAt: 'desc' } })).map((p) => pkgOut(p));
  });
}
