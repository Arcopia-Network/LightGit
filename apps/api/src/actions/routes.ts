import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { createReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { ActionJob, ActionRun } from '@lightgit/db';
import { AppError, actionSecretSchema, dispatchWorkflowSchema, paginationSchema, safeJsonParse } from '@lightgit/shared';
import { requireAdmin, requireUser } from '../plugins/auth.js';
import { serializeUserBrief } from '../serializers.js';
import { findOrg, pageArgs, sendPage } from '../modules/util.js';
import { loadRepo, repoParams } from '../modules/repos/common.js';
import { TERMINAL } from './service.js';

const runParams = repoParams.extend({ index: z.coerce.number().int().min(1) });

export const actionsRoutes: FastifyPluginAsyncZod = async (app) => {
  const { ctx } = app;
  // Artifact uploads are raw streams (scoped to this plugin)
  if (!app.hasContentTypeParser('application/octet-stream')) {
    app.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));
  }
  const svc = ctx.services.actions;

  /* =========================== runner protocol =========================== */

  const runnerToken = (req: { headers: Record<string, unknown> }) => {
    const h = req.headers['x-runner-token'] ?? String(req.headers.authorization ?? '').replace(/^RunnerToken\s+/i, '');
    return typeof h === 'string' && h ? h : undefined;
  };
  const runnerCfg = { skipCsrf: true, selfAuth: true } as const;

  app.post(
    '/actions/runner/register',
    {
      schema: {
        tags: ['actions-runner'],
        summary: 'Register a runner with a registration token',
        body: z.object({ token: z.string().min(8), name: z.string().min(1).max(100), labels: z.array(z.string().max(50)).max(30).default([]), executor: z.enum(['shell', 'docker']).default('shell'), version: z.string().max(50).default(''), os: z.string().max(50).default(''), arch: z.string().max(50).default('') }),
      },
      config: runnerCfg,
    },
    async (req, reply) => {
      const { runner, token } = await svc.register(req.body.token, req.body);
      return reply.status(201).send({ id: runner.id, name: runner.name, token, labels: runner.labels.split(',') });
    },
  );

  app.post('/actions/runner/heartbeat', { schema: { tags: ['actions-runner'], body: z.object({ status: z.enum(['idle', 'active']).default('idle') }).default({ status: 'idle' }) }, config: runnerCfg }, async (req) => {
    const runner = await svc.authenticateRunner(runnerToken(req));
    await svc.heartbeat(runner, req.body.status);
    return { ok: true };
  });

  app.post(
    '/actions/runner/acquire',
    { schema: { tags: ['actions-runner'], summary: 'Long-poll for the next job', body: z.object({ waitSeconds: z.number().int().min(0).max(60).default(25) }).default({ waitSeconds: 25 }) }, config: runnerCfg },
    async (req, reply) => {
      const runner = await svc.authenticateRunner(runnerToken(req));
      // A runner that disconnects during the long poll must not be handed a job.
      // The socket (not the request stream, which ends once the body is read)
      // tells whether the client is still there.
      const socket = req.raw.socket;
      const abort = new AbortController();
      const onClose = () => abort.abort();
      socket.once('close', onClose);
      try {
        const job = await svc.acquire(runner, req.body.waitSeconds * 1000, abort.signal);
        if (!job) return reply.status(204).send();
        if (abort.signal.aborted || socket.destroyed) {
          await svc.release(job.jobId, runner.id);
          return reply.status(204).send();
        }
        return job;
      } finally {
        socket.off('close', onClose);
      }
    },
  );

  const jobAuth = async (req: { headers: Record<string, unknown>; params: unknown }) => {
    const runner = await svc.authenticateRunner(runnerToken(req));
    const jobId = (req.params as { jobId: string }).jobId;
    const job = await svc.authenticateJob(jobId, String(req.headers['x-job-token'] ?? ''), runner);
    return { runner, job };
  };
  const jobParams = z.object({ jobId: z.string() });

  app.post(
    '/actions/runner/jobs/:jobId/logs',
    { schema: { tags: ['actions-runner'], params: jobParams, body: z.object({ text: z.string().max(4 * 1024 * 1024) }) }, config: runnerCfg, bodyLimit: 8 * 1024 * 1024 },
    async (req) => {
      const { job } = await jobAuth(req);
      if (TERMINAL.has(job.status)) return { cancelled: job.status === 'cancelled', offset: Number(job.logSize) };
      const offset = await svc.appendLog(job, req.body.text);
      return { offset, cancelled: false };
    },
  );

  app.post(
    '/actions/runner/jobs/:jobId/steps',
    { schema: { tags: ['actions-runner'], params: jobParams, body: z.object({ number: z.number().int().min(0), name: z.string().max(500), status: z.enum(['in_progress', 'success', 'failure', 'skipped', 'cancelled']), exitCode: z.number().int().nullish(), logOffset: z.number().int().min(0).optional(), logLength: z.number().int().min(0).optional(), command: z.string().max(20000).optional() }) }, config: runnerCfg },
    async (req) => {
      const { job } = await jobAuth(req);
      await svc.updateStep(job, req.body);
      const fresh = await ctx.prisma.actionJob.findUniqueOrThrow({ where: { id: job.id } });
      return { cancelled: fresh.status === 'cancelled' };
    },
  );

  app.get('/actions/runner/jobs/:jobId/state', { schema: { tags: ['actions-runner'], summary: 'Job state (cancellation check)', params: jobParams }, config: runnerCfg }, async (req) => {
    const { runner, job } = await jobAuth(req);
    await svc.heartbeat(runner, 'active');
    return { status: job.status, cancelled: job.status === 'cancelled' };
  });

  app.post(
    '/actions/runner/jobs/:jobId/complete',
    { schema: { tags: ['actions-runner'], params: jobParams, body: z.object({ status: z.enum(['success', 'failure', 'cancelled', 'timed_out']), exitCode: z.number().int().nullish(), outputs: z.record(z.string(), z.string().max(65536)).default({}) }) }, config: runnerCfg },
    async (req) => {
      const { job } = await jobAuth(req);
      await svc.completeJob(job, req.body);
      return { ok: true };
    },
  );

  app.post(
    '/actions/runner/jobs/:jobId/artifacts/:name',
    { schema: { tags: ['actions-runner'], params: jobParams.extend({ name: z.string().max(200) }) }, config: runnerCfg, bodyLimit: Number.MAX_SAFE_INTEGER },
    async (req, reply) => {
      const { job } = await jobAuth(req);
      await svc.storeArtifact(job, req.params.name, (req.body as Readable | undefined) ?? req.raw);
      return reply.status(201).send({ ok: true });
    },
  );

  /* ============================ UI / REST API ============================ */

  const runOut = async (run: ActionRun & { triggerUser?: import('@lightgit/db').User | null }) => ({
    id: run.id,
    number: run.index,
    workflow: run.workflowPath,
    name: run.workflowName,
    event: run.event,
    status: run.status,
    headSha: run.headSha,
    headBranch: run.headBranch,
    pullId: run.pullId,
    actor: run.triggerUser ? serializeUserBrief(run.triggerUser) : null,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    durationMs: run.durationMs,
    createdAt: run.createdAt.toISOString(),
  });

  const jobOut = (j: ActionJob & { steps?: import('@lightgit/db').ActionStep[]; runner?: import('@lightgit/db').Runner | null }) => ({
    id: j.id,
    key: j.jobKey,
    name: j.name,
    status: j.status,
    needs: j.needs ? j.needs.split(',') : [],
    runsOn: j.runsOn ? j.runsOn.split(',') : [],
    matrix: safeJsonParse(j.matrixJson, {}),
    outputs: safeJsonParse(j.outputsJson, {}),
    exitCode: j.exitCode,
    attempt: j.attempt,
    runner: j.runner ? { id: j.runner.id, name: j.runner.name } : null,
    logSize: Number(j.logSize),
    startedAt: j.startedAt?.toISOString() ?? null,
    finishedAt: j.finishedAt?.toISOString() ?? null,
    steps: (j.steps ?? []).sort((a, b) => a.number - b.number).map((s) => ({ number: s.number, name: s.name, status: s.status, exitCode: s.exitCode, logOffset: Number(s.logOffset), logLength: Number(s.logLength), startedAt: s.startedAt?.toISOString() ?? null, finishedAt: s.finishedAt?.toISOString() ?? null })),
  });

  async function loadRun(req: Parameters<typeof loadRepo>[1], params: { owner: string; repo: string; index: number }, level: 'read' | 'write' = 'read') {
    const { repo } = await loadRepo(ctx, req, params, 'actions', level);
    const run = await ctx.prisma.actionRun.findUnique({ where: { repoId_index: { repoId: repo.id, index: params.index } }, include: { triggerUser: true } });
    if (!run) throw AppError.notFound('Workflow run not found');
    return { repo, run };
  }

  app.get('/repos/:owner/:repo/actions/workflows', { schema: { tags: ['actions'], summary: 'Workflow files on the default branch', params: repoParams, querystring: z.object({ ref: z.string().optional() }) } }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'actions', 'read');
    if (repo.isEmpty) return [];
    const git = ctx.services.git.open(repo);
    const sha = await git.resolve(req.query.ref ?? repo.defaultBranch);
    if (!sha) return [];
    return (await svc.loadWorkflows(git, sha)).map((w) =>
      'error' in w
        ? { path: w.path, name: w.path, valid: false, error: w.error, triggers: [] }
        : { path: w.def.path, name: w.def.name, valid: true, error: null, triggers: Object.keys(w.def.on), dispatchInputs: w.def.on.workflow_dispatch?.inputs ?? null, jobs: w.def.jobs.map((j) => j.key) },
    );
  });

  app.post(
    '/repos/:owner/:repo/actions/workflows/dispatch',
    { schema: { tags: ['actions'], summary: 'Run a workflow manually (workflow_dispatch)', params: repoParams, body: dispatchWorkflowSchema.extend({ workflow: z.string().min(1).max(500) }) }, preHandler: requireUser },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'actions', 'write');
      const run = await svc.dispatch(repo, req.body.workflow, req.body.ref, req.body.inputs, { id: req.user!.id, username: req.user!.username });
      return reply.status(201).send(await runOut(run));
    },
  );

  app.get(
    '/repos/:owner/:repo/actions/runs',
    { schema: { tags: ['actions'], params: repoParams, querystring: paginationSchema.extend({ status: z.string().optional(), branch: z.string().optional(), event: z.string().optional(), workflow: z.string().optional(), sha: z.string().optional() }) } },
    async (req, reply) => {
      const { repo } = await loadRepo(ctx, req, req.params, 'actions', 'read');
      const { skip, take, page, limit } = pageArgs(req.query);
      const where = {
        repoId: repo.id,
        ...(req.query.status ? { status: req.query.status } : {}),
        ...(req.query.branch ? { headBranch: req.query.branch } : {}),
        ...(req.query.event ? { event: req.query.event } : {}),
        ...(req.query.workflow ? { workflowPath: req.query.workflow } : {}),
        ...(req.query.sha ? { headSha: req.query.sha } : {}),
      };
      const [rows, total] = await Promise.all([
        ctx.prisma.actionRun.findMany({ where, include: { triggerUser: true }, orderBy: { index: 'desc' }, skip, take }),
        ctx.prisma.actionRun.count({ where }),
      ]);
      return sendPage(reply, await Promise.all(rows.map(runOut)), total, page, limit);
    },
  );

  app.get('/repos/:owner/:repo/actions/runs/:index', { schema: { tags: ['actions'], params: runParams } }, async (req) => {
    const { run } = await loadRun(req, req.params);
    const jobs = await ctx.prisma.actionJob.findMany({ where: { runId: run.id }, include: { steps: true, runner: true }, orderBy: { createdAt: 'asc' } });
    const artifacts = await ctx.prisma.actionArtifact.findMany({ where: { runId: run.id } });
    return {
      ...(await runOut(run)),
      jobs: jobs.map(jobOut),
      artifacts: artifacts.map((a) => ({ id: a.id, name: a.name, size: Number(a.size), sha256: a.sha256, expiresAt: a.expiresAt?.toISOString() ?? null })),
    };
  });

  app.post('/repos/:owner/:repo/actions/runs/:index/cancel', { schema: { tags: ['actions'], params: runParams }, preHandler: requireUser }, async (req) => {
    const { run } = await loadRun(req, req.params, 'write');
    if (TERMINAL.has(run.status)) throw AppError.unprocessable('The run has already finished');
    await svc.cancelRun(run.id);
    return { ok: true };
  });

  app.post(
    '/repos/:owner/:repo/actions/runs/:index/rerun',
    { schema: { tags: ['actions'], params: runParams, body: z.object({ failedOnly: z.boolean().default(false) }).default({ failedOnly: false }) }, preHandler: requireUser },
    async (req) => {
      const { run } = await loadRun(req, req.params, 'write');
      if (!TERMINAL.has(run.status)) throw AppError.unprocessable('The run is still in progress');
      await svc.rerun(run, req.body.failedOnly);
      return { ok: true };
    },
  );

  /** Full log or a range; with ?follow=1 the response is an SSE stream that ends with the job */
  app.get(
    '/repos/:owner/:repo/actions/runs/:index/jobs/:jobId/logs',
    { schema: { tags: ['actions'], params: runParams.extend({ jobId: z.string() }), querystring: z.object({ offset: z.coerce.number().int().min(0).default(0), follow: z.coerce.boolean().default(false) }) } },
    async (req, reply) => {
      const { run } = await loadRun(req, req.params);
      const job = await ctx.prisma.actionJob.findFirst({ where: { id: req.params.jobId, runId: run.id } });
      if (!job) throw AppError.notFound('Job not found');
      if (!req.query.follow) {
        return reply.type('text/plain; charset=utf-8').send(await svc.readLog(job, req.query.offset));
      }
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const send = (event: string, data: unknown) => reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      let offset = req.query.offset;
      const initial = await svc.readLog(job, offset);
      if (initial) {
        send('log', { text: initial });
        offset += Buffer.byteLength(initial);
      }
      const onLog = (text: string) => send('log', { text });
      const finish = async () => {
        const fresh = await ctx.prisma.actionJob.findUnique({ where: { id: job.id }, include: { steps: true } });
        send('status', { status: fresh?.status, steps: fresh ? jobOut(fresh).steps : [] });
        if (fresh && TERMINAL.has(fresh.status)) {
          send('end', { status: fresh.status });
          cleanup();
          reply.raw.end();
        }
      };
      const onStatus = () => void finish();
      const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);
      const cleanup = () => {
        clearInterval(ping);
        svc.bus.off(`log:${job.id}`, onLog);
        svc.bus.off(`job:${job.id}`, onStatus);
      };
      svc.bus.on(`log:${job.id}`, onLog);
      svc.bus.on(`job:${job.id}`, onStatus);
      req.raw.on('close', cleanup);
      await finish();
      return reply;
    },
  );

  app.get(
    '/repos/:owner/:repo/actions/runs/:index/artifacts/:artifactId',
    { schema: { tags: ['actions'], params: runParams.extend({ artifactId: z.string() }) } },
    async (req, reply) => {
      const { run } = await loadRun(req, req.params);
      const a = await ctx.prisma.actionArtifact.findFirst({ where: { id: req.params.artifactId, runId: run.id } });
      if (!a) throw AppError.notFound('Artifact not found');
      void reply.type('application/octet-stream').header('content-length', String(a.size)).header('content-disposition', `attachment; filename="${encodeURIComponent(a.name)}"`);
      return reply.send(createReadStream(svc.artifactPath(a.storagePath)));
    },
  );

  /* ========================== secrets / variables ========================= */

  const secretScopes: Array<[string, z.AnyZodObject, (req: Parameters<typeof loadRepo>[1]) => Promise<{ repoId?: string; orgId?: string }>]> = [
    ['/repos/:owner/:repo/actions', repoParams, async (req) => ({ repoId: (await loadRepo(ctx, req, req.params as { owner: string; repo: string }, 'settings', 'admin')).repo.id })],
    [
      '/orgs/:org/actions',
      z.object({ org: z.string() }),
      async (req) => {
        const org = await findOrg(ctx, (req.params as { org: string }).org);
        await ctx.services.perms.requireOrgRole(req.auth, org.id, 'admin');
        return { orgId: org.id };
      },
    ],
  ];

  for (const [prefix, params, scope] of secretScopes) {
    app.get(`${prefix}/secrets`, { schema: { tags: ['actions'], params }, preHandler: requireUser }, async (req) => {
      const where = await scope(req);
      const rows = await ctx.prisma.actionSecret.findMany({ where, orderBy: { name: 'asc' } });
      // Values are never returned
      return rows.map((s) => ({ name: s.name, createdAt: s.createdAt.toISOString(), updatedAt: s.updatedAt.toISOString() }));
    });
    app.put(`${prefix}/secrets/:name`, { schema: { tags: ['actions'], params: params.extend({ name: z.string() }), body: actionSecretSchema.pick({ value: true }) }, preHandler: requireUser }, async (req) => {
      const where = await scope(req);
      const name = (req.params as { name: string }).name.toUpperCase();
      if (!/^[A-Z_][A-Z0-9_]{0,99}$/.test(name) || name.startsWith('GITHUB_')) throw AppError.unprocessable('Invalid secret name');
      const count = await ctx.prisma.actionSecret.count({ where });
      const existing = await ctx.prisma.actionSecret.findFirst({ where: { ...where, name } });
      if (!existing && count >= ctx.config.actions.max_secrets_per_repo) throw AppError.unprocessable('Too many secrets');
      const valueEnc = ctx.secrets.encrypt(req.body.value);
      if (existing) await ctx.prisma.actionSecret.update({ where: { id: existing.id }, data: { valueEnc } });
      else await ctx.prisma.actionSecret.create({ data: { ...where, name, valueEnc } });
      await ctx.services.audit.fromRequest(req, { action: 'actions.secret_set', targetType: where.repoId ? 'repo' : 'org', targetId: where.repoId ?? where.orgId ?? '', targetName: name });
      return { name };
    });
    app.delete(`${prefix}/secrets/:name`, { schema: { tags: ['actions'], params: params.extend({ name: z.string() }) }, preHandler: requireUser }, async (req) => {
      const where = await scope(req);
      const res = await ctx.prisma.actionSecret.deleteMany({ where: { ...where, name: (req.params as { name: string }).name.toUpperCase() } });
      if (!res.count) throw AppError.notFound('Secret not found');
      return { ok: true };
    });
    app.get(`${prefix}/variables`, { schema: { tags: ['actions'], params }, preHandler: requireUser }, async (req) => {
      const where = await scope(req);
      return (await ctx.prisma.actionVariable.findMany({ where, orderBy: { name: 'asc' } })).map((v) => ({ name: v.name, value: v.value, updatedAt: v.updatedAt.toISOString() }));
    });
    app.put(`${prefix}/variables/:name`, { schema: { tags: ['actions'], params: params.extend({ name: z.string() }), body: z.object({ value: z.string().max(65536) }) }, preHandler: requireUser }, async (req) => {
      const where = await scope(req);
      const name = (req.params as { name: string }).name.toUpperCase();
      if (!/^[A-Z_][A-Z0-9_]{0,99}$/.test(name)) throw AppError.unprocessable('Invalid variable name');
      const existing = await ctx.prisma.actionVariable.findFirst({ where: { ...where, name } });
      if (existing) await ctx.prisma.actionVariable.update({ where: { id: existing.id }, data: { value: req.body.value } });
      else await ctx.prisma.actionVariable.create({ data: { ...where, name, value: req.body.value } });
      return { name, value: req.body.value };
    });
    app.delete(`${prefix}/variables/:name`, { schema: { tags: ['actions'], params: params.extend({ name: z.string() }) }, preHandler: requireUser }, async (req) => {
      const where = await scope(req);
      const res = await ctx.prisma.actionVariable.deleteMany({ where: { ...where, name: (req.params as { name: string }).name.toUpperCase() } });
      if (!res.count) throw AppError.notFound('Variable not found');
      return { ok: true };
    });
  }

  /* ============================ runner management ========================== */

  const runnerOut = (r: import('@lightgit/db').Runner) => ({
    id: r.id,
    name: r.name,
    labels: r.labels.split(','),
    executor: r.executor,
    status: r.status,
    version: r.version,
    os: r.os,
    arch: r.arch,
    scope: r.repoId ? 'repo' : r.ownerId ? 'owner' : 'site',
    lastSeenAt: r.lastSeenAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  });

  app.get('/admin/runners', { schema: { tags: ['admin'] }, preHandler: requireAdmin }, async () => (await ctx.prisma.runner.findMany({ orderBy: { createdAt: 'asc' } })).map(runnerOut));
  app.post('/admin/runners/registration-token', { schema: { tags: ['admin'], summary: 'Create a site-wide runner registration token (valid 1h)' }, preHandler: requireAdmin }, async () => ({ token: await svc.createRegistrationToken({}) }));
  app.delete('/admin/runners/:id', { schema: { tags: ['admin'], params: z.object({ id: z.string() }) }, preHandler: requireAdmin }, async (req) => {
    await ctx.prisma.runner.delete({ where: { id: req.params.id } });
    return { ok: true };
  });
  app.get('/repos/:owner/:repo/actions/runners', { schema: { tags: ['actions'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
    return (await ctx.prisma.runner.findMany({ where: { OR: [{ repoId: repo.id }, { ownerId: repo.ownerId, repoId: null }, { ownerId: null, repoId: null }] } })).map(runnerOut);
  });
  app.post('/repos/:owner/:repo/actions/runners/registration-token', { schema: { tags: ['actions'], params: repoParams }, preHandler: requireUser }, async (req) => {
    const { repo } = await loadRepo(ctx, req, req.params, 'settings', 'admin');
    return { token: await svc.createRegistrationToken({ repoId: repo.id }) };
  });
};
