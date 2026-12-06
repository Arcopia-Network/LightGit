import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, createReleaseSchema, paginationSchema } from '@lightgit/shared';
import type { Release, ReleaseAsset, User } from '@lightgit/db';
import { requireUser } from '../../plugins/auth.js';
import { serializeUserBrief } from '../../serializers.js';
import { pageArgs, sendPage } from '../util.js';
import { loadRepo, repoParams } from './common.js';
import type { RepoWithOwner } from '../../services/repos.js';

export const releaseRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  const svc = ctx.services.releases;

  const assetUrl = (repo: RepoWithOwner, release: Release, asset: ReleaseAsset) =>
    `${ctx.config.server.base_url}/api/v1/repos/${repo.owner.username}/${repo.name}/releases/download/${encodeURIComponent(release.tagName)}/${encodeURIComponent(asset.name)}`;

  const serialize = (repo: RepoWithOwner, r: Release & { assets?: ReleaseAsset[]; author?: User | null }) => ({
    id: r.id,
    tagName: r.tagName,
    target: r.targetCommitish,
    sha: r.sha,
    title: r.title || r.tagName,
    body: r.bodyMarkdown,
    isDraft: r.isDraft,
    isPrerelease: r.isPrerelease,
    numDownloads: r.numDownloads,
    author: r.author ? serializeUserBrief(r.author) : null,
    assets: (r.assets ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      size: Number(a.size),
      contentType: a.contentType,
      sha256: a.sha256,
      downloads: a.downloads,
      downloadUrl: assetUrl(repo, r, a),
      createdAt: a.createdAt.toISOString(),
    })),
    archives: r.isDraft
      ? null
      : {
          zip: `${ctx.config.server.base_url}/api/v1/repos/${repo.owner.username}/${repo.name}/archive/${encodeURIComponent(r.tagName)}.zip`,
          tarGz: `${ctx.config.server.base_url}/api/v1/repos/${repo.owner.username}/${repo.name}/archive/${encodeURIComponent(r.tagName)}.tar.gz`,
        },
    publishedAt: r.publishedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  });

  async function getRelease(repo: RepoWithOwner, id: string, canWrite: boolean) {
    const r = await ctx.prisma.release.findFirst({ where: { id, repoId: repo.id }, include: { assets: { orderBy: { createdAt: 'asc' } }, author: true } });
    if (!r || (r.isDraft && !canWrite)) throw AppError.notFound('Release not found');
    return r;
  }

  app.get(
    '/repos/:owner/:repo/releases',
    { schema: { tags: ['releases'], summary: 'List releases', params: repoParams, querystring: paginationSchema } },
    async (req, reply) => {
      const { repo, perm } = await loadRepo(ctx, req, req.params, 'releases', 'read');
      const canWrite = ['write', 'admin', 'owner'].includes(perm.units.releases);
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = { repoId: repo.id, isTagOnly: false, ...(canWrite ? {} : { isDraft: false }) };
      const [rows, total] = await Promise.all([
        ctx.prisma.release.findMany({ where, include: { assets: { orderBy: { createdAt: 'asc' } }, author: true }, orderBy: [{ isDraft: 'desc' }, { publishedAt: 'desc' }, { createdAt: 'desc' }], skip, take }),
        ctx.prisma.release.count({ where }),
      ]);
      return sendPage(reply, rows.map((r) => serialize(repo, r)), total, page, limit);
    },
  );

  app.get('/repos/:owner/:repo/releases/latest', { schema: { tags: ['releases'], params: repoParams } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'releases', 'read');
    const r = await ctx.prisma.release.findFirst({
      where: { repoId: repo.id, isDraft: false, isPrerelease: false, isTagOnly: false },
      orderBy: { publishedAt: 'desc' },
      include: { assets: true, author: true },
    });
    if (!r) throw AppError.notFound('No published release');
    return serialize(repo, r);
  });

  app.get('/repos/:owner/:repo/releases/tags/*', { schema: { tags: ['releases'], params: repoParams.extend({ '*': z.string() }) } }, async (req) => {
    const { repo, perm } = await loadRepo(ctx, req, req.params, 'releases', 'read');
    const r = await ctx.prisma.release.findUnique({ where: { repoId_tagName: { repoId: repo.id, tagName: req.params['*'] } }, include: { assets: true, author: true } });
    if (!r || r.isTagOnly || (r.isDraft && !['write', 'admin', 'owner'].includes(perm.units.releases))) throw AppError.notFound('Release not found');
    return serialize(repo, r);
  });

  app.get('/repos/:owner/:repo/releases/:id', { schema: { tags: ['releases'], params: repoParams.extend({ id: z.string() }) } }, async (req) => {
    const { repo, perm } = await loadRepo(ctx, req, req.params, 'releases', 'read');
    return serialize(repo, await getRelease(repo, req.params.id, ['write', 'admin', 'owner'].includes(perm.units.releases)));
  });

  app.post(
    '/repos/:owner/:repo/releases',
    { schema: { tags: ['releases'], summary: 'Create a release', params: repoParams, body: createReleaseSchema }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'releases', 'write');
      const r = await svc.create(repo, req.body, req);
      return reply.status(201).send(serialize(repo, await getRelease(repo, r.id, true)));
    },
  );

  app.patch(
    '/repos/:owner/:repo/releases/:id',
    { schema: { tags: ['releases'], params: repoParams.extend({ id: z.string() }), body: createReleaseSchema.partial() }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'releases', 'write');
      const r = await getRelease(repo, req.params.id, true);
      await svc.update(repo, r, req.body, req);
      return serialize(repo, await getRelease(repo, r.id, true));
    },
  );

  app.delete(
    '/repos/:owner/:repo/releases/:id',
    {
      schema: { tags: ['releases'], params: repoParams.extend({ id: z.string() }), querystring: z.object({ deleteTag: z.coerce.boolean().default(false) }) },
      preHandler: requireUser,
    },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'releases', 'write');
      if (req.query.deleteTag) await ctx.services.perms.assertRepo(req.auth, repo, 'code', 'write');
      await svc.remove(repo, await getRelease(repo, req.params.id, true), req.query.deleteTag, req);
      return { ok: true };
    },
  );

  /* -------------------------------- assets -------------------------------- */

  app.post(
    '/repos/:owner/:repo/releases/:id/assets',
    {
      schema: {
        tags: ['releases'],
        summary: 'Upload release assets (multipart/form-data, one or more "file" fields)',
        params: repoParams.extend({ id: z.string() }),
        querystring: z.object({ name: z.string().max(255).optional() }),
        consumes: ['multipart/form-data', 'application/octet-stream'],
      },
      preHandler: requireUser,
    },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'releases', 'write');
      const release = await getRelease(repo, req.params.id, true);
      const user = req.user as User;
      const created: ReleaseAsset[] = [];
      if (req.isMultipart()) {
        for await (const part of req.files({ limits: { fileSize: ctx.config.storage.max_attachment_size, files: 20 } })) {
          created.push(await svc.addAsset(repo, release, req.query.name && created.length === 0 ? req.query.name : part.filename, part.mimetype, part.file, user.id));
        }
      } else {
        // Raw body upload: ?name=<filename>
        if (!req.query.name) throw AppError.badRequest('The "name" query parameter is required for raw uploads');
        created.push(await svc.addAsset(repo, release, req.query.name, String(req.headers['content-type'] ?? 'application/octet-stream'), req.raw, user.id));
      }
      if (created.length === 0) throw AppError.badRequest('No file was uploaded');
      return reply.status(201).send(serialize(repo, await getRelease(repo, release.id, true)).assets.filter((a) => created.some((c) => c.id === a.id)));
    },
  );

  app.delete(
    '/repos/:owner/:repo/releases/:id/assets/:assetId',
    { schema: { tags: ['releases'], params: repoParams.extend({ id: z.string(), assetId: z.string() }) }, preHandler: requireUser },
    async (req) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'releases', 'write');
      const release = await getRelease(repo, req.params.id, true);
      const asset = release.assets.find((a) => a.id === req.params.assetId);
      if (!asset) throw AppError.notFound('Asset not found');
      await svc.removeAsset(asset);
      return { ok: true };
    },
  );

  app.get(
    '/repos/:owner/:repo/releases/download/:tag/:name',
    { schema: { tags: ['releases'], summary: 'Download a release asset', params: repoParams.extend({ tag: z.string(), name: z.string() }) } },
    async (req, reply) => {
      const { repo, perm } = await loadRepo(ctx, req, req.params, 'releases', 'read');
      const release = await ctx.prisma.release.findUnique({ where: { repoId_tagName: { repoId: repo.id, tagName: req.params.tag } } });
      if (!release || (release.isDraft && !['write', 'admin', 'owner'].includes(perm.units.releases))) throw AppError.notFound('Release not found');
      const asset = await ctx.prisma.releaseAsset.findUnique({ where: { releaseId_name: { releaseId: release.id, name: req.params.name } } });
      if (!asset) throw AppError.notFound('Asset not found');
      const stream = await svc.openAsset(asset);
      void reply
        .type(asset.contentType || 'application/octet-stream')
        .header('content-length', String(asset.size))
        .header('content-disposition', `attachment; filename="${encodeURIComponent(asset.name)}"`)
        .header('x-content-type-options', 'nosniff')
        .header('x-checksum-sha256', asset.sha256);
      return reply.send(stream);
    },
  );
};
