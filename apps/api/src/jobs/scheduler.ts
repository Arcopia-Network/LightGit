/**
 * Background scheduler: runs cron jobs (mirror sync, cleanup, gc, stats).
 *
 * A tiny 5-field cron matcher is used so no extra dependency is needed.
 * Jobs never overlap with themselves; every run is logged with its duration.
 */
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { dirSize } from '../lib/fs.js';

function matchField(field: string, value: number, min: number, max: number): boolean {
  for (const part of field.split(',')) {
    const [rangePart = '*', stepPart] = part.split('/');
    const step = stepPart ? Number(stepPart) : 1;
    let lo = min;
    let hi = max;
    if (rangePart !== '*') {
      const [a, b] = rangePart.split('-');
      lo = Number(a);
      hi = b !== undefined ? Number(b) : stepPart ? max : lo;
    }
    if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
  }
  return false;
}

/** Does the 5-field cron expression match this minute? (UTC) */
export function cronMatches(expr: string, d: Date): boolean {
  const [min = '*', hour = '*', dom = '*', mon = '*', dow = '*'] = expr.trim().split(/\s+/);
  return (
    matchField(min, d.getUTCMinutes(), 0, 59) &&
    matchField(hour, d.getUTCHours(), 0, 23) &&
    matchField(dom, d.getUTCDate(), 1, 31) &&
    matchField(mon, d.getUTCMonth() + 1, 1, 12) &&
    matchField(dow, d.getUTCDay(), 0, 6)
  );
}

export interface Job {
  name: string;
  schedule: string;
  run: (ctx: AppContext, log: AppLogger) => Promise<string | void>;
}

export const JOBS: Job[] = [];

export interface JobState {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastStatus: 'success' | 'failure' | null;
  lastSummary: string;
  lastDurationMs: number;
  runs: number;
  failures: number;
}

const state = new Map<string, JobState>();

export function registerJob(job: Job): void {
  if (!JOBS.some((j) => j.name === job.name)) JOBS.push(job);
}

/** Register the built-in jobs (idempotent); also used when cron is disabled so admins can run them */
export function registerDefaultJobs(ctx: AppContext): void {
  const c = ctx.config.cron;
  registerJob({ name: 'mirror_sync', schedule: c.mirror_sync, run: mirrorSync });
  registerJob({ name: 'cleanup_tokens', schedule: c.cleanup_tokens, run: cleanupTokens });
  registerJob({ name: 'cleanup_audit', schedule: c.cleanup_audit, run: cleanupAudit });
  registerJob({ name: 'repo_gc', schedule: c.repo_gc, run: repoGc });
  registerJob({ name: 'stats_refresh', schedule: c.stats_refresh, run: statsRefresh });
  registerJob({ name: 'code_index', schedule: c.code_index, run: (cx) => cx.services.search.reconcile() });
  registerJob({ name: 'package_cleanup', schedule: c.package_cleanup, run: packageCleanup });
}

export function jobStates(ctx: AppContext) {
  registerDefaultJobs(ctx);
  return JOBS.map((j) => ({
    name: j.name,
    schedule: j.schedule,
    enabled: ctx.config.cron.enabled,
    ...(state.get(j.name) ?? { running: false, lastStartedAt: null, lastFinishedAt: null, lastStatus: null, lastSummary: '', lastDurationMs: 0, runs: 0, failures: 0 }),
  }));
}

export function findJob(ctx: AppContext, name: string): Job | undefined {
  registerDefaultJobs(ctx);
  return JOBS.find((j) => j.name === name);
}

/** Run a job now; resolves with its final state. Never runs a job twice concurrently. */
export async function runJob(ctx: AppContext, job: Job, trigger: 'schedule' | 'manual' = 'schedule'): Promise<JobState> {
  const log = moduleLogger(ctx.logger, 'cron').child({ job: job.name, trigger });
  const st: JobState = state.get(job.name) ?? { running: false, lastStartedAt: null, lastFinishedAt: null, lastStatus: null, lastSummary: '', lastDurationMs: 0, runs: 0, failures: 0 };
  state.set(job.name, st);
  if (st.running) {
    log.debug('previous run still in progress, skipping');
    return st;
  }
  if (!ctx.db) return st;
  st.running = true;
  st.lastStartedAt = new Date().toISOString();
  const started = Date.now();
  try {
    const summary = await job.run(ctx, log);
    st.lastStatus = 'success';
    st.lastSummary = summary ?? '';
    log.info({ durationMs: Date.now() - started }, `job ${job.name} finished${summary ? `: ${summary}` : ''}`);
  } catch (err) {
    st.lastStatus = 'failure';
    st.failures += 1;
    st.lastSummary = (err as Error).message;
    log.error({ err, durationMs: Date.now() - started }, `job ${job.name} failed`);
  } finally {
    st.running = false;
    st.runs += 1;
    st.lastDurationMs = Date.now() - started;
    st.lastFinishedAt = new Date().toISOString();
  }
  return st;
}

export function startScheduler(ctx: AppContext): () => void {
  const log = moduleLogger(ctx.logger, 'cron');
  registerDefaultJobs(ctx);

  let lastMinute = -1;
  const tick = () => {
    const now = new Date();
    const minute = Math.floor(now.getTime() / 60_000);
    if (minute === lastMinute) return;
    lastMinute = minute;
    for (const job of JOBS) {
      if (cronMatches(job.schedule, now)) void runJob(ctx, job);
    }
  };
  const timer = setInterval(tick, 15_000);
  timer.unref();
  log.info({ jobs: JOBS.map((j) => `${j.name}=${j.schedule}`) }, `scheduler started with ${JOBS.length} jobs`);
  // Mirrors due while the server was down are synced shortly after startup,
  // and repositories pushed while indexing was off get indexed
  setTimeout(() => void runJob(ctx, JOBS.find((j) => j.name === 'mirror_sync') as Job), 30_000).unref();
  setTimeout(() => void runJob(ctx, JOBS.find((j) => j.name === 'code_index') as Job), 10_000).unref();
  return () => {
    clearInterval(timer);
    log.info('scheduler stopped');
  };
}

/* ------------------------------- jobs ---------------------------------- */

async function mirrorSync(ctx: AppContext, log: AppLogger): Promise<string> {
  const due = await ctx.prisma.mirrorConfig.findMany({ where: { enabled: true, nextSyncAt: { lte: new Date() } }, take: 50 });
  let ok = 0;
  let failed = 0;
  for (const m of due) {
    const res = await ctx.services.repos.syncMirror(m.repoId).catch((err: Error) => ({ ok: false, error: err.message }));
    if (res.ok) ok += 1;
    else {
      failed += 1;
      log.warn({ repoId: m.repoId, error: res.error }, 'mirror sync failed');
    }
  }
  return `${ok} synced, ${failed} failed`;
}

async function cleanupTokens(ctx: AppContext): Promise<string> {
  const now = new Date();
  const [sessions, tokens, otp] = await Promise.all([
    ctx.prisma.session.deleteMany({ where: { OR: [{ expiresAt: { lt: now } }, { revokedAt: { lt: new Date(now.getTime() - 7 * 86_400_000) } }] } }),
    ctx.prisma.accessToken.deleteMany({ where: { revokedAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } } }),
    ctx.prisma.oneTimeToken.deleteMany({ where: { expiresAt: { lt: now } } }),
  ]);
  return `${sessions.count} sessions, ${tokens.count} revoked tokens, ${otp.count} one-time tokens removed`;
}

async function cleanupAudit(ctx: AppContext): Promise<string> {
  const retention = ctx.config.security.audit.retention;
  const cutoff = new Date(Date.now() - retention);
  const audit = retention > 0 ? await ctx.prisma.auditLog.deleteMany({ where: { createdAt: { lt: cutoff } } }) : { count: 0 };
  // Keep only the newest N deliveries per webhook
  const limit = ctx.config.webhook.history_limit;
  let deliveries = 0;
  const hooks = await ctx.prisma.webhook.findMany({ select: { id: true } });
  for (const h of hooks) {
    const old = await ctx.prisma.webhookDelivery.findMany({ where: { webhookId: h.id }, orderBy: { createdAt: 'desc' }, skip: limit, select: { id: true } });
    if (old.length) {
      deliveries += (await ctx.prisma.webhookDelivery.deleteMany({ where: { id: { in: old.map((o) => o.id) } } })).count;
    }
  }
  return `${audit.count} audit entries, ${deliveries} webhook deliveries removed`;
}

async function repoGc(ctx: AppContext, log: AppLogger): Promise<string> {
  let done = 0;
  const repos = ctx.config.git.auto_gc ? await ctx.prisma.repository.findMany({ where: { deletedAt: null, isEmpty: false }, select: { id: true, relPath: true } }) : [];
  for (const r of repos) {
    try {
      await ctx.services.git.open(r).gc(true);
      done += 1;
    } catch (err) {
      log.warn({ repo: r.relPath, err: (err as Error).message }, 'gc failed');
    }
  }
  const lfs = await lfsOrphans(ctx, log);
  return `${ctx.config.git.auto_gc ? `${done}/${repos.length} repositories collected` : 'auto_gc disabled'}, ${lfs} orphaned LFS objects removed`;
}

/** Recursively list files under dir as paths relative to root */
async function walkFiles(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(root, full)));
    else if (e.isFile()) out.push(path.relative(root, full));
  }
  return out;
}

/** LFS files on disk that no repository references any more (older than 1 day) */
async function lfsOrphans(ctx: AppContext, log: AppLogger): Promise<number> {
  const files = await walkFiles(ctx.paths.lfs);
  let removed = 0;
  for (const rel of files) {
    const oid = path.basename(rel);
    if (!/^[0-9a-f]{64}$/.test(oid)) continue;
    const refs = await ctx.prisma.lfsObject.count({ where: { oid } });
    if (refs > 0) continue;
    const full = path.join(ctx.paths.lfs, rel);
    const st = await stat(full).catch(() => null);
    if (!st || Date.now() - st.mtimeMs < 86_400_000) continue;
    await rm(full, { force: true });
    removed += 1;
    log.debug({ oid }, 'orphaned LFS object removed');
  }
  return removed;
}

/** Package blobs without any package_files row, and stale temporary uploads */
async function packageCleanup(ctx: AppContext, log: AppLogger): Promise<string> {
  const root = ctx.paths.packages;
  let blobs = 0;
  let temps = 0;
  for (const rel of await walkFiles(path.join(root, 'blobs'))) {
    const storagePath = path.join('blobs', rel);
    const refs = await ctx.prisma.packageFile.count({ where: { storagePath } });
    if (refs > 0) continue;
    const full = path.join(root, storagePath);
    const st = await stat(full).catch(() => null);
    if (!st || Date.now() - st.mtimeMs < 3_600_000) continue;
    await rm(full, { force: true });
    blobs += 1;
    log.debug({ storagePath }, 'orphaned package blob removed');
  }
  for (const rel of await walkFiles(path.join(root, 'tmp'))) {
    const full = path.join(root, 'tmp', rel);
    const st = await stat(full).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 3_600_000) {
      await rm(full, { force: true });
      temps += 1;
    }
  }
  return `${blobs} orphaned package blobs, ${temps} temporary uploads removed`;
}

async function statsRefresh(ctx: AppContext, log: AppLogger): Promise<string> {
  const repos = await ctx.prisma.repository.findMany({ where: { deletedAt: null }, select: { id: true, relPath: true, ownerId: true } });
  const perOwner = new Map<string, bigint>();
  for (const r of repos) {
    try {
      const git = ctx.services.git.open(r);
      const size = BigInt(await git.sizeBytes());
      const lfs = await ctx.prisma.lfsObject.aggregate({ where: { repoId: r.id }, _sum: { size: true } });
      await ctx.prisma.repository.update({ where: { id: r.id }, data: { sizeBytes: size, lfsSizeBytes: lfs._sum.size ?? BigInt(0) } });
      perOwner.set(r.ownerId, (perOwner.get(r.ownerId) ?? BigInt(0)) + size + (lfs._sum.size ?? BigInt(0)));
    } catch (err) {
      log.debug({ repo: r.relPath, err: (err as Error).message }, 'stats refresh failed for repository');
    }
  }
  for (const [ownerId, total] of perOwner) {
    await ctx.prisma.user.update({ where: { id: ownerId }, data: { storageUsed: total } }).catch(() => undefined);
  }
  const counters = await Promise.all([
    ctx.prisma.repository.findMany({ select: { id: true } }).then(async (rs) => {
      for (const r of rs) {
        const [stars, forks, watches, issues, closedIssues, pulls, closedPulls] = await Promise.all([
          ctx.prisma.star.count({ where: { repoId: r.id } }),
          ctx.prisma.repository.count({ where: { forkFromId: r.id, deletedAt: null } }),
          ctx.prisma.watch.count({ where: { repoId: r.id, mode: { not: 'ignoring' } } }),
          ctx.prisma.issue.count({ where: { repoId: r.id, isPull: false, deletedAt: null } }),
          ctx.prisma.issue.count({ where: { repoId: r.id, isPull: false, state: 'closed', deletedAt: null } }),
          ctx.prisma.issue.count({ where: { repoId: r.id, isPull: true, deletedAt: null } }),
          ctx.prisma.issue.count({ where: { repoId: r.id, isPull: true, state: 'closed', deletedAt: null } }),
        ]);
        await ctx.prisma.repository.update({
          where: { id: r.id },
          data: { numStars: stars, numForks: forks, numWatches: watches, numIssues: issues, numClosedIssues: closedIssues, numPulls: pulls, numClosedPulls: closedPulls },
        });
      }
      return rs.length;
    }),
    dirSize(ctx.paths.lfs),
  ]);
  return `${repos.length} repositories measured, ${counters[0]} counters reconciled`;
}
