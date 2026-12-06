/**
 * Actions: CI/CD engine.
 *
 * Flow
 *   1. A domain event (push, pull_request, release, issues, schedule,
 *      workflow_dispatch) reads the workflow files at the event's commit from
 *      the configured workflow directories (.workflows/, .lightgit/workflows/,
 *      .github/workflows/).
 *   2. Every matching workflow becomes an ActionRun; each job (or matrix
 *      combination) becomes an ActionJob ("blocked" until its needs finish).
 *   3. Runners long-poll `acquire`; the scheduler hands out the oldest queued
 *      job whose runs-on labels the runner satisfies, together with a
 *      single-use job token, resolved env, secrets and a checkout token.
 *   4. The runner streams log chunks and step results; logs are appended to
 *      <actions.log_dir>/<runId>/<jobId>.log and fanned out to SSE viewers.
 *   5. When a job ends, dependants are unblocked or skipped; when every job
 *      ended the run is concluded, a commit status is written and
 *      `workflow_run` is published (webhooks, notifications).
 *
 * Jobs of runners that stop heartbeating are failed after the heartbeat
 * timeout; jobs exceeding timeout-minutes are cancelled.
 */
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';
import type { ActionJob, ActionRun, Runner } from '@lightgit/db';
import { AppError, parseCsv, safeJsonParse, type DomainEvent } from '@lightgit/shared';
import { ZERO_SHA, type Repo } from '@lightgit/git-core';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { sha256Hex } from '../lib/crypto.js';
import { cronMatches } from '../jobs/scheduler.js';
import { toEventRepo, type RepoWithOwner } from '../services/repos.js';
import { condition, interpolate } from '@lightgit/shared';
import { expandMatrix, parseWorkflow, pathsMatch, refMatches, WorkflowError, type JobDef, type WorkflowDef } from './workflow.js';

export const TERMINAL = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out']);

export interface TriggerContext {
  event: 'push' | 'pull_request' | 'release' | 'issues' | 'schedule' | 'workflow_dispatch';
  action?: string;
  ref: string;
  sha: string;
  beforeSha?: string;
  actorId: string | null;
  actor: string;
  pullId?: string;
  pullIndex?: number;
  baseRef?: string;
  headRepo?: string;
  inputs?: Record<string, string>;
  payload: Record<string, unknown>;
}

export interface JobPayload {
  jobId: string;
  runId: string;
  runIndex: number;
  token: string;
  repository: string;
  cloneUrl: string;
  sha: string;
  ref: string;
  workflow: string;
  job: JobDef & { matrix: Record<string, unknown> };
  env: Record<string, string>;
  secrets: Record<string, string>;
  context: Record<string, unknown>;
  timeoutMs: number;
}

interface Waiter {
  runner: Runner;
  /** a claim is in flight */
  busy: boolean;
  /** woken while busy: claim once more */
  again: boolean;
  done: boolean;
  /** resolve the long-poll; false when it already finished */
  finish: (j: JobPayload | null) => boolean;
  timer: NodeJS.Timeout;
}

export class ActionsService {
  private readonly logger: AppLogger;
  /** `log:<jobId>` emits appended chunks; `job:<jobId>` emits status changes */
  readonly bus = new EventEmitter();
  private waiters: Waiter[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'actions');
    this.bus.setMaxListeners(0);
  }

  get enabled(): boolean {
    return this.ctx.config.actions.enabled;
  }

  start(): void {
    if (!this.enabled) {
      this.logger.info('actions are disabled');
      return;
    }
    this.timer = setInterval(() => void this.maintenance().catch((err) => this.logger.error({ err }, 'actions maintenance failed')), 15_000);
    this.timer.unref();
    this.logger.info({ workflowDirs: this.ctx.config.actions.workflow_dirs }, 'actions scheduler started');
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    for (const w of [...this.waiters]) w.finish(null);
    this.waiters = [];
  }

  /* ------------------------------ workflows ------------------------------ */

  async loadWorkflows(git: Repo, sha: string): Promise<Array<{ def: WorkflowDef } | { path: string; error: string }>> {
    const out: Array<{ def: WorkflowDef } | { path: string; error: string }> = [];
    for (const dir of this.ctx.config.actions.workflow_dirs) {
      const entry = await git.entry(sha, dir.replace(/\/+$/, '')).catch(() => null);
      if (!entry || entry.type !== 'dir') continue;
      for (const f of await git.tree(sha, entry.path)) {
        if (f.type !== 'file' || !/\.ya?ml$/.test(f.name)) continue;
        try {
          const text = (await git.blob(f.sha, 1024 * 1024)).toString('utf8');
          out.push({ def: parseWorkflow(f.path, text) });
        } catch (err) {
          out.push({ path: f.path, error: (err as Error).message });
        }
      }
      // First directory containing workflows wins (like GitHub/.github/workflows)
      if (out.length) break;
    }
    return out;
  }

  private async changedFiles(git: Repo, before: string | undefined, after: string): Promise<string[] | null> {
    if (!before || before === ZERO_SHA) return null;
    const out = await git.git.text(['diff', '--name-only', before, after], { cwd: git.dir }).catch(() => null);
    return out === null ? null : out.split('\n').filter(Boolean);
  }

  private matches(def: WorkflowDef, t: TriggerContext, changed: string[] | null): boolean {
    switch (t.event) {
      case 'push':
        return Boolean(def.on.push) && refMatches(def.on.push!, t.ref) && pathsMatch(def.on.push!, changed);
      case 'pull_request': {
        const f = def.on.pull_request;
        if (!f) return false;
        const types = f.types ?? ['opened', 'synchronize', 'reopened'];
        return types.includes(t.action ?? '') && refMatches({ branches: f.branches, branchesIgnore: f.branchesIgnore }, `refs/heads/${t.baseRef}`) && pathsMatch(f, changed);
      }
      case 'release':
        return Boolean(def.on.release) && (def.on.release!.types ?? ['published']).includes(t.action ?? '');
      case 'issues':
        return Boolean(def.on.issues) && (def.on.issues!.types ?? ['opened']).includes(t.action ?? '');
      case 'schedule':
        return Boolean(def.on.schedule?.length);
      case 'workflow_dispatch':
        return Boolean(def.on.workflow_dispatch);
    }
  }

  /** Create runs for every workflow matching the trigger */
  async trigger(repo: RepoWithOwner, t: TriggerContext, only?: string): Promise<ActionRun[]> {
    if (!this.enabled || repo.isEmpty || repo.isArchived) return [];
    if (!parseCsv(repo.enabledUnits).includes('actions')) return [];
    const git = this.ctx.services.git.open(repo);
    const workflows = await this.loadWorkflows(git, t.sha);
    const changed = t.event === 'push' || t.event === 'pull_request' ? await this.changedFiles(git, t.beforeSha, t.sha) : null;
    const runs: ActionRun[] = [];
    for (const w of workflows) {
      if ('error' in w) {
        if (!only || only === w.path) this.logger.warn({ repo: `${repo.owner.username}/${repo.name}`, workflow: w.path, error: w.error }, 'invalid workflow file');
        continue;
      }
      if (only && w.def.path !== only) continue;
      if (!only && !this.matches(w.def, t, changed)) continue;
      runs.push(await this.createRun(repo, w.def, t));
    }
    return runs;
  }

  private async createRun(repo: RepoWithOwner, def: WorkflowDef, t: TriggerContext): Promise<ActionRun> {
    const index = (await this.ctx.prisma.actionRun.count({ where: { repoId: repo.id } })) + 1;
    const run = await this.ctx.prisma.actionRun.create({
      data: {
        repoId: repo.id,
        index: await this.nextRunIndex(repo.id, index),
        workflowPath: def.path,
        workflowName: def.name,
        event: t.event,
        triggerUserId: t.actorId,
        headSha: t.sha,
        headBranch: t.ref.replace(/^refs\/(heads|tags)\//, ''),
        pullId: t.pullId ?? null,
        status: 'queued',
        payloadJson: JSON.stringify({ trigger: t, workflowEnv: def.env }),
      },
    });
    for (const job of def.jobs) {
      const combos = job.strategy ? expandMatrix(job.strategy.matrix) : [];
      const instances = combos.length ? combos : [{}];
      for (const [i, matrix] of instances.entries()) {
        const suffix = combos.length ? ` (${Object.values(matrix).map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v))).join(', ')})` : '';
        await this.ctx.prisma.actionJob.create({
          data: {
            runId: run.id,
            jobKey: combos.length ? `${job.key}#${i + 1}` : job.key,
            name: `${interpolate(job.name, { matrix })}${job.name.includes('${{') ? '' : suffix}`,
            needs: job.needs.join(','),
            runsOn: job.runsOn.join(','),
            status: job.needs.length ? 'blocked' : 'queued',
            definitionJson: JSON.stringify(job),
            matrixJson: JSON.stringify(matrix),
          },
        });
      }
    }
    await this.setCommitStatus(repo, run, 'pending');
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, run: run.index, workflow: def.path, event: t.event, jobs: def.jobs.length, sha: t.sha.slice(0, 10) }, `workflow run #${run.index} queued (${def.name})`);
    this.ctx.events.publish({ type: 'workflow_run', action: 'queued', repo: toEventRepo(repo), actor: { id: t.actorId, username: t.actor }, runId: run.id, runIndex: run.index, status: 'queued' });
    await this.evaluateJobs(run.id);
    this.wakeRunners();
    return run;
  }

  private async nextRunIndex(repoId: string, guess: number): Promise<number> {
    const max = await this.ctx.prisma.actionRun.aggregate({ where: { repoId }, _max: { index: true } });
    return Math.max(guess, (max._max.index ?? 0) + 1);
  }

  /* ------------------------------ scheduling ----------------------------- */

  /** Unblock or skip jobs based on their needs; conclude the run when done */
  async evaluateJobs(runId: string): Promise<void> {
    // Resolving one job can unblock (or skip) its dependants: iterate to a fixpoint
    for (let pass = 0; pass < 100; pass += 1) {
      if (!(await this.evaluatePass(runId))) break;
    }
    const fresh = await this.ctx.prisma.actionJob.findMany({ where: { runId } });
    if (fresh.every((j) => TERMINAL.has(j.status))) await this.concludeRun(runId, fresh);
    else if (fresh.some((j) => j.status === 'queued')) this.wakeRunners();
  }

  /** One evaluation pass; returns true when any job changed state */
  private async evaluatePass(runId: string): Promise<boolean> {
    let changed = false;
    const jobs = await this.ctx.prisma.actionJob.findMany({ where: { runId } });
    const byKey = new Map<string, ActionJob[]>();
    for (const j of jobs) {
      const base = j.jobKey.split('#')[0] as string;
      byKey.set(base, [...(byKey.get(base) ?? []), j]);
    }
    const run = await this.ctx.prisma.actionRun.findUniqueOrThrow({ where: { id: runId } });
    for (const j of jobs.filter((x) => x.status === 'blocked')) {
      const needs = parseCsv(j.needs);
      const deps = needs.flatMap((n) => byKey.get(n) ?? []);
      if (!deps.every((d) => TERMINAL.has(d.status))) continue;
      const def = safeJsonParse<JobDef>(j.definitionJson, {} as JobDef);
      const anyFailed = deps.some((d) => d.status === 'failure' || d.status === 'timed_out');
      const anyCancelled = deps.some((d) => d.status === 'cancelled');
      const needsCtx = this.needsContext(deps, byKey, needs);
      const status = anyCancelled ? 'cancelled' : anyFailed ? 'failure' : 'success';
      const run_ = condition(def.if, { ...this.baseContext(run), needs: needsCtx, matrix: safeJsonParse(j.matrixJson, {}), __status: status }, 'success()');
      await this.ctx.prisma.actionJob.update({ where: { id: j.id }, data: { status: run_ ? 'queued' : 'skipped', ...(run_ ? {} : { finishedAt: new Date() }) } });
      changed = true;
    }
    // Jobs without needs but with an if: evaluated at queue time
    for (const j of jobs.filter((x) => x.status === 'queued' && !x.startedAt && !parseCsv(x.needs).length)) {
      const def = safeJsonParse<JobDef>(j.definitionJson, {} as JobDef);
      if (def.if && !condition(def.if, { ...this.baseContext(run), matrix: safeJsonParse(j.matrixJson, {}), needs: {} })) {
        await this.ctx.prisma.actionJob.update({ where: { id: j.id }, data: { status: 'skipped', finishedAt: new Date() } });
        changed = true;
      }
    }
    return changed;
  }

  private needsContext(_deps: ActionJob[], byKey: Map<string, ActionJob[]>, needs: string[]) {
    const out: Record<string, { result: string; outputs: Record<string, string> }> = {};
    for (const n of needs) {
      const instances = byKey.get(n) ?? [];
      const result = instances.some((i) => i.status === 'failure' || i.status === 'timed_out') ? 'failure' : instances.some((i) => i.status === 'cancelled') ? 'cancelled' : instances.every((i) => i.status === 'skipped') ? 'skipped' : 'success';
      const outputs = Object.assign({}, ...instances.map((i) => safeJsonParse<Record<string, string>>(i.outputsJson, {})));
      out[n] = { result, outputs };
    }
    return out;
  }

  private async concludeRun(runId: string, jobs: ActionJob[]): Promise<void> {
    const run = await this.ctx.prisma.actionRun.findUniqueOrThrow({ where: { id: runId } });
    if (TERMINAL.has(run.status)) return;
    const status = jobs.some((j) => j.status === 'failure' || j.status === 'timed_out') ? 'failure' : jobs.some((j) => j.status === 'cancelled') ? 'cancelled' : jobs.every((j) => j.status === 'skipped') ? 'skipped' : 'success';
    const finishedAt = new Date();
    const updated = await this.ctx.prisma.actionRun.update({
      where: { id: runId },
      data: { status, finishedAt, durationMs: run.startedAt ? finishedAt.getTime() - run.startedAt.getTime() : 0 },
    });
    const repo = await this.ctx.services.repos.byId(run.repoId);
    await this.setCommitStatus(repo, updated, status === 'success' ? 'success' : status === 'skipped' ? 'success' : status === 'cancelled' ? 'error' : 'failure');
    this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, run: run.index, status, durationMs: updated.durationMs }, `workflow run #${run.index} ${status}`);
    this.bus.emit(`run:${runId}`, status);
    this.ctx.events.publish({ type: 'workflow_run', action: 'completed', repo: toEventRepo(repo), actor: { id: run.triggerUserId, username: '' }, runId: run.id, runIndex: run.index, status });
  }

  private async setCommitStatus(repo: RepoWithOwner, run: ActionRun, state: 'pending' | 'success' | 'failure' | 'error'): Promise<void> {
    const context = `${run.workflowName} (${run.event})`;
    await this.ctx.prisma.commitStatus.create({
      data: {
        repoId: repo.id,
        sha: run.headSha,
        state,
        context,
        targetUrl: `${this.ctx.config.server.base_url}/${repo.owner.username}/${repo.name}/actions/runs/${run.index}`,
        description: state === 'pending' ? 'Workflow is running' : `Workflow ${state === 'success' ? 'succeeded' : state === 'error' ? 'was cancelled' : 'failed'}`,
      },
    });
    // Required status checks may now pass: refresh PRs on this sha
    if (run.pullId) await this.ctx.services.pulls.refresh(repo, run.pullId).catch(() => undefined);
  }

  /* -------------------------------- runners ------------------------------- */

  /** Exchange a registration token for a runner token */
  async register(registrationToken: string, info: { name: string; labels: string[]; executor: string; version: string; os: string; arch: string }) {
    const configured = this.ctx.config.actions.runner_registration_token;
    let scope: { ownerId: string | null; repoId: string | null } = { ownerId: null, repoId: null };
    if (configured && registrationToken === configured) {
      // site-wide runner
    } else {
      const ott = await this.ctx.prisma.oneTimeToken.findUnique({ where: { tokenHash: sha256Hex(registrationToken) } });
      if (!ott || ott.purpose !== 'runner_register' || ott.expiresAt < new Date()) throw AppError.unauthorized('Invalid or expired runner registration token');
      const p = safeJsonParse<{ ownerId?: string; repoId?: string }>(ott.payloadJson, {});
      scope = { ownerId: p.ownerId ?? null, repoId: p.repoId ?? null };
    }
    const token = `lgr_${randomBytes(24).toString('base64url')}`;
    const runner = await this.ctx.prisma.runner.create({
      data: {
        name: info.name.slice(0, 100),
        tokenHash: sha256Hex(token),
        labels: Array.from(new Set(['self-hosted', ...info.labels])).join(','),
        executor: info.executor === 'docker' ? 'docker' : 'shell',
        version: info.version.slice(0, 50),
        os: info.os.slice(0, 50),
        arch: info.arch.slice(0, 50),
        status: 'idle',
        lastSeenAt: new Date(),
        ...scope,
      },
    });
    this.logger.info({ runner: runner.name, id: runner.id, labels: runner.labels, executor: runner.executor, scope }, `runner "${runner.name}" registered`);
    return { runner, token };
  }

  async createRegistrationToken(scope: { ownerId?: string; repoId?: string }, ttlMs = 60 * 60_000): Promise<string> {
    const token = `lgrt_${randomBytes(18).toString('base64url')}`;
    await this.ctx.prisma.oneTimeToken.create({
      data: { purpose: 'runner_register', tokenHash: sha256Hex(token), payloadJson: JSON.stringify(scope), expiresAt: new Date(Date.now() + ttlMs) },
    });
    return token;
  }

  async authenticateRunner(token: string | undefined): Promise<Runner> {
    if (!token) throw AppError.unauthorized('Missing runner token');
    const runner = await this.ctx.prisma.runner.findUnique({ where: { tokenHash: sha256Hex(token) } });
    if (!runner) throw AppError.unauthorized('Invalid runner token');
    return runner;
  }

  async heartbeat(runner: Runner, status: 'idle' | 'active'): Promise<void> {
    await this.ctx.prisma.runner.update({ where: { id: runner.id }, data: { status, lastSeenAt: new Date() } });
  }

  private runnerEligible(runner: Runner, job: ActionJob, run: ActionRun & { repo: { ownerId: string } }): boolean {
    if (runner.repoId && runner.repoId !== run.repoId) return false;
    if (runner.ownerId && runner.ownerId !== run.repo.ownerId) return false;
    const labels = new Set(parseCsv(runner.labels).map((l) => l.toLowerCase()));
    const wanted = parseCsv(job.runsOn).map((l) => l.toLowerCase());
    // "ubuntu-latest" style labels are served by any linux runner
    return wanted.every((w) => labels.has(w) || (/^ubuntu|^linux/.test(w) && labels.has('linux')));
  }

  /**
   * Long-poll for a job; resolves null after `waitMs` without work or when
   * `signal` aborts (runner disconnected). Each waiter has at most one claim
   * in flight, and a job claimed for a waiter that has already gone is
   * released back to the queue, so jobs are never assigned without delivery.
   */
  async acquire(runner: Runner, waitMs: number, signal?: AbortSignal): Promise<JobPayload | null> {
    await this.heartbeat(runner, 'idle');
    const job = await this.claim(runner);
    if (job || waitMs <= 0 || signal?.aborted) return job;
    return new Promise((resolve) => {
      const entry: Waiter = {
        runner,
        busy: false,
        again: false,
        done: false,
        finish: (j: JobPayload | null) => {
          if (entry.done) return false;
          entry.done = true;
          clearTimeout(entry.timer);
          signal?.removeEventListener('abort', onAbort);
          this.waiters = this.waiters.filter((w) => w !== entry);
          resolve(j);
          return true;
        },
        timer: setTimeout(() => entry.finish(null), waitMs),
      };
      const onAbort = () => entry.finish(null);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(entry);
    });
  }

  /** Runners currently long-polling for work */
  waitingRunners(): number {
    return this.waiters.length;
  }

  private wakeRunners(): void {
    for (const w of [...this.waiters]) void this.tryWaiter(w);
  }

  private async tryWaiter(w: Waiter): Promise<void> {
    if (w.done) return;
    if (w.busy) {
      // A claim is in flight and may have looked before the new job existed
      w.again = true;
      return;
    }
    w.busy = true;
    try {
      do {
        w.again = false;
        const job = await this.claim(w.runner);
        if (job) {
          if (!w.finish(job)) await this.release(job.jobId, w.runner.id);
          return;
        }
      } while (w.again && !w.done);
    } catch (err) {
      this.logger.error({ err, runner: w.runner.name }, 'failed to claim a job for a waiting runner');
    } finally {
      w.busy = false;
    }
  }

  /** Put a claimed but undelivered job back into the queue */
  async release(jobId: string, runnerId: string): Promise<void> {
    const res = await this.ctx.prisma.actionJob.updateMany({
      where: { id: jobId, runnerId, status: 'in_progress' },
      data: { status: 'queued', runnerId: null, startedAt: null, tokenHash: '' },
    });
    if (res.count) {
      this.logger.warn({ jobId, runnerId }, 'job released back to the queue (runner did not receive it)');
      this.wakeRunners();
    }
  }

  private async claim(runner: Runner): Promise<JobPayload | null> {
    const candidates = await this.ctx.prisma.actionJob.findMany({
      where: { status: 'queued', runnerId: null },
      include: { run: { include: { repo: true } } },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    for (const job of candidates) {
      if (!this.runnerEligible(runner, job, job.run)) continue;
      const running = await this.ctx.prisma.actionJob.count({ where: { status: 'in_progress', run: { repoId: job.run.repoId } } });
      if (running >= this.ctx.config.actions.max_concurrent_jobs_per_repo) continue;
      const def = safeJsonParse<JobDef>(job.definitionJson, {} as JobDef);
      if (def.strategy?.maxParallel) {
        const base = job.jobKey.split('#')[0];
        const siblings = await this.ctx.prisma.actionJob.count({ where: { runId: job.runId, status: 'in_progress', jobKey: { startsWith: `${base}#` } } });
        if (siblings >= def.strategy.maxParallel) continue;
      }
      const token = `lgj_${randomBytes(24).toString('base64url')}`;
      // Optimistic claim: only one runner wins
      const res = await this.ctx.prisma.actionJob.updateMany({
        where: { id: job.id, status: 'queued', runnerId: null },
        data: { status: 'in_progress', runnerId: runner.id, startedAt: new Date(), tokenHash: sha256Hex(token), logPath: path.join(job.runId, `${job.id}.log`) },
      });
      if (res.count !== 1) continue;
      if (!job.run.startedAt) await this.ctx.prisma.actionRun.update({ where: { id: job.runId }, data: { status: 'in_progress', startedAt: new Date() } });
      await this.ctx.prisma.runner.update({ where: { id: runner.id }, data: { status: 'active', lastSeenAt: new Date() } });
      this.logger.info({ runner: runner.name, job: job.name, jobId: job.id, run: job.run.index }, `job "${job.name}" assigned to runner "${runner.name}"`);
      this.bus.emit(`job:${job.id}`, 'in_progress');
      return this.buildPayload(job.id, token);
    }
    return null;
  }

  private baseContext(run: ActionRun, repo?: RepoWithOwner) {
    const payload = safeJsonParse<{ trigger?: TriggerContext }>(run.payloadJson, {});
    const t = payload.trigger;
    return {
      github: {
        event_name: run.event,
        sha: run.headSha,
        ref: t?.ref ?? '',
        ref_name: run.headBranch,
        repository: repo ? `${repo.owner.username}/${repo.name}` : '',
        repository_owner: repo?.owner.username ?? '',
        actor: t?.actor ?? '',
        run_id: run.id,
        run_number: run.index,
        workflow: run.workflowName,
        server_url: this.ctx.config.server.base_url,
        base_ref: t?.baseRef ?? '',
        head_ref: t?.event === 'pull_request' ? run.headBranch : '',
        event: t?.payload ?? {},
      },
      inputs: t?.inputs ?? {},
    };
  }

  private async buildPayload(jobId: string, token: string): Promise<JobPayload> {
    const job = await this.ctx.prisma.actionJob.findUniqueOrThrow({ where: { id: jobId }, include: { run: true } });
    const repo = await this.ctx.services.repos.byId(job.run.repoId);
    const def = safeJsonParse<JobDef>(job.definitionJson, {} as JobDef);
    const matrix = safeJsonParse<Record<string, unknown>>(job.matrixJson, {});
    const runPayload = safeJsonParse<{ workflowEnv?: Record<string, string> }>(job.run.payloadJson, {});
    const [secretRows, varRows] = await Promise.all([
      this.ctx.prisma.actionSecret.findMany({ where: { OR: [{ repoId: repo.id }, ...(repo.owner.type === 'org' ? [{ orgId: repo.ownerId }] : [])] } }),
      this.ctx.prisma.actionVariable.findMany({ where: { OR: [{ repoId: repo.id }, ...(repo.owner.type === 'org' ? [{ orgId: repo.ownerId }] : [])] } }),
    ]);
    // Repository values override organization values
    const secrets: Record<string, string> = {};
    for (const s of [...secretRows.filter((r) => r.orgId), ...secretRows.filter((r) => r.repoId)]) secrets[s.name] = this.ctx.secrets.decrypt(s.valueEnc);
    // Pull requests from forks never receive secrets
    const trigger = safeJsonParse<{ trigger?: TriggerContext }>(job.run.payloadJson, {}).trigger;
    const fromFork = trigger?.event === 'pull_request' && trigger.headRepo && trigger.headRepo !== `${repo.owner.username}/${repo.name}`;
    const vars: Record<string, string> = {};
    for (const v of [...varRows.filter((r) => r.orgId), ...varRows.filter((r) => r.repoId)]) vars[v.name] = v.value;
    const jobs = await this.ctx.prisma.actionJob.findMany({ where: { runId: job.runId } });
    const byKey = new Map<string, ActionJob[]>();
    for (const j of jobs) byKey.set(j.jobKey.split('#')[0] as string, [...(byKey.get(j.jobKey.split('#')[0] as string) ?? []), j]);
    const context = {
      ...this.baseContext(job.run, repo),
      matrix,
      needs: this.needsContext([], byKey, def.needs),
      vars,
      secrets: fromFork ? {} : secrets,
      job: { status: 'success' },
      runner: { os: 'Linux', temp: '', tool_cache: '' },
    };
    const evalCtx = { ...context, env: {} as Record<string, string> };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...(runPayload.workflowEnv ?? {}), ...def.env })) env[k] = interpolate(v, { ...evalCtx, env });
    const checkoutToken = this.ctx.purposeJwt.sign({ sub: job.id, typ: 'actions_checkout', repo: repo.id }, this.ctx.config.actions.job_timeout + 10 * 60_000);
    return {
      jobId: job.id,
      runId: job.runId,
      runIndex: job.run.index,
      token,
      repository: `${repo.owner.username}/${repo.name}`,
      cloneUrl: `${this.ctx.config.server.base_url}/${repo.owner.username}/${repo.name}.git`,
      sha: job.run.headSha,
      ref: trigger?.ref ?? `refs/heads/${job.run.headBranch}`,
      workflow: job.run.workflowPath,
      job: { ...def, matrix, name: job.name },
      env: {
        ...env,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        LIGHTGIT_ACTIONS: 'true',
        GITHUB_SHA: job.run.headSha,
        GITHUB_REF: trigger?.ref ?? '',
        GITHUB_REF_NAME: job.run.headBranch,
        GITHUB_REPOSITORY: `${repo.owner.username}/${repo.name}`,
        GITHUB_REPOSITORY_OWNER: repo.owner.username,
        GITHUB_RUN_ID: job.runId,
        GITHUB_RUN_NUMBER: String(job.run.index),
        GITHUB_JOB: job.jobKey.split('#')[0] as string,
        GITHUB_EVENT_NAME: job.run.event,
        GITHUB_WORKFLOW: job.run.workflowName,
        GITHUB_ACTOR: trigger?.actor ?? '',
        GITHUB_SERVER_URL: this.ctx.config.server.base_url,
        GITHUB_TOKEN: checkoutToken,
      },
      secrets: fromFork ? {} : { ...secrets, GITHUB_TOKEN: checkoutToken },
      context: { ...context, secrets: {} },
      timeoutMs: Math.min(def.timeoutMinutes * 60_000, this.ctx.config.actions.job_timeout),
    };
  }

  async authenticateJob(jobId: string, token: string | undefined, runner: Runner): Promise<ActionJob> {
    const job = await this.ctx.prisma.actionJob.findUnique({ where: { id: jobId } });
    if (!job || job.runnerId !== runner.id || !token || job.tokenHash !== sha256Hex(token)) throw AppError.forbidden('Invalid job token');
    return job;
  }

  /* --------------------------------- logs --------------------------------- */

  logFile(job: Pick<ActionJob, 'logPath' | 'runId' | 'id'>): string {
    const rel = job.logPath || path.join(job.runId, `${job.id}.log`);
    const full = path.resolve(this.ctx.paths.actionLogs, rel);
    if (!full.startsWith(path.resolve(this.ctx.paths.actionLogs) + path.sep)) throw AppError.notFound('Log not found');
    return full;
  }

  /** Mask secret values in log output before it is stored */
  private async maskFor(job: ActionJob): Promise<(s: string) => string> {
    const run = await this.ctx.prisma.actionRun.findUniqueOrThrow({ where: { id: job.runId }, include: { repo: true } });
    const rows = await this.ctx.prisma.actionSecret.findMany({ where: { OR: [{ repoId: run.repoId }, { orgId: run.repo.ownerId }] } });
    const values = rows.map((r) => this.ctx.secrets.decrypt(r.valueEnc)).filter((v) => v.length >= 3).sort((a, b) => b.length - a.length);
    return (s: string) => values.reduce((acc, v) => acc.split(v).join('***'), s);
  }

  private masks = new Map<string, (s: string) => string>();

  async appendLog(job: ActionJob, chunk: string): Promise<number> {
    const file = this.logFile(job);
    await mkdir(path.dirname(file), { recursive: true });
    let mask = this.masks.get(job.id);
    if (!mask) {
      mask = await this.maskFor(job);
      this.masks.set(job.id, mask);
    }
    const text = mask(chunk);
    const size = Number(job.logSize);
    if (size + Buffer.byteLength(text) > this.ctx.config.actions.max_log_size) {
      if (size < this.ctx.config.actions.max_log_size) {
        const note = '\n[log truncated: max_log_size reached]\n';
        await appendFile(file, note);
        await this.ctx.prisma.actionJob.update({ where: { id: job.id }, data: { logSize: BigInt(this.ctx.config.actions.max_log_size) } });
        this.bus.emit(`log:${job.id}`, note);
      }
      return size;
    }
    await appendFile(file, text);
    const updated = await this.ctx.prisma.actionJob.update({ where: { id: job.id }, data: { logSize: { increment: Buffer.byteLength(text) } } });
    this.bus.emit(`log:${job.id}`, text);
    return Number(updated.logSize);
  }

  async readLog(job: ActionJob, offset = 0): Promise<string> {
    try {
      const file = this.logFile(job);
      const st = await stat(file);
      if (offset >= st.size) return '';
      const chunks: Buffer[] = [];
      for await (const c of createReadStream(file, { start: offset })) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    } catch {
      return '';
    }
  }

  /* --------------------------- step / job results --------------------------- */

  async updateStep(job: ActionJob, input: { number: number; name: string; status: string; exitCode?: number | null; logOffset?: number; logLength?: number; command?: string }): Promise<void> {
    const now = new Date();
    await this.ctx.prisma.actionStep.upsert({
      where: { jobId_number: { jobId: job.id, number: input.number } },
      create: {
        jobId: job.id,
        number: input.number,
        name: input.name.slice(0, 500),
        commandText: (input.command ?? '').slice(0, 20000),
        status: input.status,
        exitCode: input.exitCode ?? null,
        logOffset: BigInt(input.logOffset ?? 0),
        logLength: BigInt(input.logLength ?? 0),
        startedAt: now,
        ...(TERMINAL.has(input.status) ? { finishedAt: now } : {}),
      },
      update: {
        status: input.status,
        exitCode: input.exitCode ?? null,
        ...(input.logLength !== undefined ? { logLength: BigInt(input.logLength) } : {}),
        ...(TERMINAL.has(input.status) ? { finishedAt: now } : {}),
      },
    });
    this.bus.emit(`job:${job.id}`, 'step');
  }

  async completeJob(job: ActionJob, input: { status: 'success' | 'failure' | 'cancelled' | 'timed_out'; exitCode?: number | null; outputs?: Record<string, string> }): Promise<void> {
    if (TERMINAL.has(job.status)) return;
    const def = safeJsonParse<JobDef>(job.definitionJson, {} as JobDef);
    // continue-on-error turns a failure into a success for dependants and the run
    const status = input.status === 'failure' && def.continueOnError ? 'success' : input.status;
    await this.ctx.prisma.actionJob.update({
      where: { id: job.id },
      data: { status, exitCode: input.exitCode ?? null, finishedAt: new Date(), outputsJson: JSON.stringify(input.outputs ?? {}), tokenHash: '' },
    });
    if (job.runnerId) await this.ctx.prisma.runner.update({ where: { id: job.runnerId }, data: { status: 'idle', lastSeenAt: new Date() } }).catch(() => undefined);
    this.masks.delete(job.id);
    this.logger.info({ jobId: job.id, job: job.name, status, exitCode: input.exitCode }, `job "${job.name}" ${status}`);
    this.bus.emit(`job:${job.id}`, status);
    // fail-fast: a failing matrix instance cancels its siblings
    if (status === 'failure' && def.strategy?.failFast !== false && job.jobKey.includes('#')) {
      const base = job.jobKey.split('#')[0];
      await this.ctx.prisma.actionJob.updateMany({ where: { runId: job.runId, jobKey: { startsWith: `${base}#` }, status: { in: ['queued', 'blocked'] } }, data: { status: 'cancelled', finishedAt: new Date() } });
    }
    await this.evaluateJobs(job.runId);
  }

  /* -------------------------------- control ------------------------------- */

  async cancelRun(runId: string): Promise<void> {
    const jobs = await this.ctx.prisma.actionJob.findMany({ where: { runId, status: { in: ['queued', 'blocked', 'in_progress'] } } });
    for (const j of jobs) {
      await this.ctx.prisma.actionJob.update({ where: { id: j.id }, data: { status: 'cancelled', finishedAt: new Date() } });
      this.bus.emit(`job:${j.id}`, 'cancelled');
    }
    await this.evaluateJobs(runId);
    this.logger.info({ runId, jobs: jobs.length }, 'workflow run cancelled');
  }

  /** Re-run a whole run (new attempt of every job) or only its failed jobs */
  async rerun(run: ActionRun, failedOnly: boolean): Promise<void> {
    const jobs = await this.ctx.prisma.actionJob.findMany({ where: { runId: run.id } });
    const targets = failedOnly ? jobs.filter((j) => ['failure', 'cancelled', 'timed_out'].includes(j.status)) : jobs;
    if (targets.length === 0) throw AppError.unprocessable('Nothing to re-run');
    for (const j of targets) {
      await rm(this.logFile(j), { force: true });
      await this.ctx.prisma.actionStep.deleteMany({ where: { jobId: j.id } });
      await this.ctx.prisma.actionJob.update({
        where: { id: j.id },
        data: { status: parseCsv(j.needs).length ? 'blocked' : 'queued', runnerId: null, startedAt: null, finishedAt: null, exitCode: null, logSize: BigInt(0), attempt: { increment: 1 }, outputsJson: '{}', tokenHash: '' },
      });
    }
    await this.ctx.prisma.actionRun.update({ where: { id: run.id }, data: { status: 'queued', finishedAt: null, durationMs: 0 } });
    const repo = await this.ctx.services.repos.byId(run.repoId);
    await this.setCommitStatus(repo, run, 'pending');
    await this.evaluateJobs(run.id);
    this.wakeRunners();
    this.logger.info({ run: run.index, jobs: targets.length, failedOnly }, `workflow run #${run.index} re-run`);
  }

  /* ------------------------------ artifacts ------------------------------ */

  async storeArtifact(job: ActionJob, name: string, body: Readable): Promise<void> {
    if (!/^[A-Za-z0-9._ -]{1,200}$/.test(name)) throw AppError.unprocessable('Invalid artifact name');
    const dir = path.join(this.ctx.paths.actionArtifacts, job.runId);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${createHash('sha1').update(name).digest('hex')}.bin`);
    const hash = createHash('sha256');
    let size = 0;
    const max = this.ctx.config.actions.max_artifact_size;
    await pipeline(
      body,
      new Transform({
        transform(chunk: Buffer, _e, cb) {
          size += chunk.length;
          if (size > max) return cb(new AppError('payload_too_large', `Artifact exceeds ${max} bytes`));
          hash.update(chunk);
          cb(null, chunk);
        },
      }),
      createWriteStream(file),
    );
    const retention = this.ctx.config.actions.artifact_retention;
    const sha256 = hash.digest('hex');
    await this.ctx.prisma.actionArtifact.upsert({
      where: { runId_name: { runId: job.runId, name } },
      create: { runId: job.runId, name, storagePath: path.relative(this.ctx.paths.actionArtifacts, file), size: BigInt(size), sha256, expiresAt: retention ? new Date(Date.now() + retention) : null },
      update: { storagePath: path.relative(this.ctx.paths.actionArtifacts, file), size: BigInt(size), sha256, createdAt: new Date() },
    });
    this.logger.info({ runId: job.runId, artifact: name, size }, 'artifact uploaded');
  }

  artifactPath(storagePath: string): string {
    const full = path.resolve(this.ctx.paths.actionArtifacts, storagePath);
    if (!full.startsWith(path.resolve(this.ctx.paths.actionArtifacts) + path.sep)) throw AppError.notFound('Artifact not found');
    return full;
  }

  /* ------------------------------ maintenance ----------------------------- */

  private async maintenance(): Promise<void> {
    if (!this.ctx.db) return;
    const now = Date.now();
    // Runners that stopped heartbeating are offline; their running jobs fail
    const stale = await this.ctx.prisma.runner.findMany({ where: { status: { not: 'offline' }, lastSeenAt: { lt: new Date(now - this.ctx.config.actions.runner_heartbeat_timeout) } } });
    for (const r of stale) {
      await this.ctx.prisma.runner.update({ where: { id: r.id }, data: { status: 'offline' } });
      const lost = await this.ctx.prisma.actionJob.findMany({ where: { runnerId: r.id, status: 'in_progress' } });
      for (const j of lost) {
        await this.appendLog(j, `\n[runner "${r.name}" went offline: job failed]\n`).catch(() => 0);
        await this.completeJob(j, { status: 'failure' });
      }
      this.logger.warn({ runner: r.name, lostJobs: lost.length }, `runner "${r.name}" is offline`);
    }
    // Hard job timeout
    const running = await this.ctx.prisma.actionJob.findMany({ where: { status: 'in_progress' } });
    for (const j of running) {
      const def = safeJsonParse<JobDef>(j.definitionJson, {} as JobDef);
      const limit = Math.min((def.timeoutMinutes ?? 360) * 60_000, this.ctx.config.actions.job_timeout) + 60_000;
      if (j.startedAt && now - j.startedAt.getTime() > limit) {
        await this.appendLog(j, '\n[job exceeded its timeout]\n').catch(() => 0);
        await this.completeJob(j, { status: 'timed_out' });
      }
    }
    // Scheduled workflows (minute resolution)
    const minute = Math.floor(now / 60_000);
    if (minute !== this.lastScheduleMinute) {
      this.lastScheduleMinute = minute;
      await this.runSchedules(new Date(minute * 60_000)).catch((err) => this.logger.error({ err }, 'schedule evaluation failed'));
    }
    // Expired artifacts and old logs
    const expired = await this.ctx.prisma.actionArtifact.findMany({ where: { expiresAt: { lt: new Date() } }, take: 100 });
    for (const a of expired) {
      await rm(this.artifactPath(a.storagePath), { force: true });
      await this.ctx.prisma.actionArtifact.delete({ where: { id: a.id } });
    }
  }

  private lastScheduleMinute = -1;

  private async runSchedules(at: Date): Promise<void> {
    const repos = await this.ctx.prisma.repository.findMany({ where: { deletedAt: null, isEmpty: false, isArchived: false, enabledUnits: { contains: 'actions' } }, include: { owner: true } });
    for (const repo of repos) {
      const git = this.ctx.services.git.open(repo);
      const sha = await git.resolve(`refs/heads/${repo.defaultBranch}`).catch(() => null);
      if (!sha) continue;
      for (const w of await this.loadWorkflows(git, sha)) {
        if ('error' in w || !w.def.on.schedule?.some((c) => cronMatches(c, at))) continue;
        await this.createRun(repo, w.def, { event: 'schedule', ref: `refs/heads/${repo.defaultBranch}`, sha, actorId: null, actor: 'schedule', payload: { schedule: w.def.on.schedule } });
      }
    }
  }

  /* ------------------------------ event hook ------------------------------ */

  async onEvent(event: DomainEvent): Promise<void> {
    if (!this.enabled || !('repo' in event) || !event.repo) return;
    const repo = await this.ctx.services.repos.byId(event.repo.id).catch(() => null);
    if (!repo) return;
    const actor = event.actor;
    switch (event.type) {
      case 'push':
        for (const c of event.changes) {
          if (c.changeType === 'delete') continue;
          await this.trigger(repo, { event: 'push', ref: c.refName, sha: c.newSha, beforeSha: c.oldSha, actorId: actor.id, actor: actor.username, payload: { ref: c.refName, before: c.oldSha, after: c.newSha } });
        }
        return;
      case 'pull_request': {
        if (!['opened', 'synchronized', 'reopened'].includes(event.action)) return;
        const pull = await this.ctx.prisma.pullRequest.findUnique({ where: { id: event.pullId } });
        if (!pull) return;
        const headRepo = pull.headRepoId ? await this.ctx.services.repos.byId(pull.headRepoId).catch(() => null) : null;
        const fork = headRepo && headRepo.id !== repo.id;
        if (fork && !this.ctx.config.actions.allow_fork_pr_run) {
          this.logger.info({ repo: `${repo.owner.username}/${repo.name}`, pull: pull.index }, 'workflows not run for pull request from fork (allow_fork_pr_run=false)');
          return;
        }
        await this.trigger(repo, {
          event: 'pull_request',
          action: event.action === 'synchronized' ? 'synchronize' : event.action,
          ref: `refs/pull/${pull.index}/head`,
          sha: pull.headSha,
          beforeSha: pull.mergeBaseSha,
          actorId: actor.id,
          actor: actor.username,
          pullId: pull.id,
          pullIndex: pull.index,
          baseRef: pull.baseBranch,
          headRepo: headRepo ? `${headRepo.owner.username}/${headRepo.name}` : undefined,
          payload: { number: pull.index, pull_request: { head: { ref: pull.headBranch, sha: pull.headSha }, base: { ref: pull.baseBranch, sha: pull.baseSha } } },
        });
        return;
      }
      case 'release': {
        if (event.action !== 'published') return;
        const git = this.ctx.services.git.open(repo);
        const sha = await git.resolve(`refs/tags/${event.tagName}`);
        if (sha) await this.trigger(repo, { event: 'release', action: 'published', ref: `refs/tags/${event.tagName}`, sha, actorId: actor.id, actor: actor.username, payload: { release: { tag_name: event.tagName } } });
        return;
      }
      case 'issues': {
        const git = this.ctx.services.git.open(repo);
        const sha = await git.resolve(`refs/heads/${repo.defaultBranch}`);
        if (sha) await this.trigger(repo, { event: 'issues', action: event.action, ref: `refs/heads/${repo.defaultBranch}`, sha, actorId: actor.id, actor: actor.username, payload: { action: event.action, issue: { number: event.issueIndex } } });
        return;
      }
      default:
        return;
    }
  }

  /** Validate workflow_dispatch inputs and start a run */
  async dispatch(repo: RepoWithOwner, workflowPath: string, ref: string, inputs: Record<string, string>, actor: { id: string; username: string }): Promise<ActionRun> {
    const git = this.ctx.services.git.open(repo);
    const fullRef = ref.startsWith('refs/') ? ref : (await git.refExists(`refs/heads/${ref}`)) ? `refs/heads/${ref}` : `refs/tags/${ref}`;
    const sha = await git.resolve(fullRef);
    if (!sha) throw AppError.unprocessable(`Ref "${ref}" not found`);
    const workflows = await this.loadWorkflows(git, sha);
    const found = workflows.find((w) => ('def' in w ? w.def.path : w.path) === workflowPath);
    if (!found) throw AppError.notFound(`Workflow ${workflowPath} not found at ${ref}`);
    if ('error' in found) throw AppError.unprocessable(found.error);
    if (!found.def.on.workflow_dispatch) throw AppError.unprocessable('This workflow does not have a workflow_dispatch trigger');
    const declared = found.def.on.workflow_dispatch.inputs;
    const resolved: Record<string, string> = {};
    for (const [k, spec] of Object.entries(declared)) {
      const v = inputs[k] ?? spec.default;
      if (spec.required && (v === undefined || v === '')) throw AppError.unprocessable(`Input "${k}" is required`);
      if (spec.options && v !== undefined && !spec.options.includes(v)) throw AppError.unprocessable(`Input "${k}" must be one of ${spec.options.join(', ')}`);
      if (spec.type === 'boolean' && v !== undefined && !['true', 'false'].includes(v)) throw AppError.unprocessable(`Input "${k}" must be true or false`);
      if (v !== undefined) resolved[k] = v;
    }
    for (const k of Object.keys(inputs)) if (!(k in declared)) throw AppError.unprocessable(`Unknown input "${k}"`);
    return this.createRun(repo, found.def, { event: 'workflow_dispatch', ref: fullRef, sha, actorId: actor.id, actor: actor.username, inputs: resolved, payload: { inputs: resolved, ref: fullRef } });
  }
}

export { WorkflowError };
