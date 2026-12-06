/**
 * LightGit runner: executes Actions jobs.
 *
 *   lightgit-runner register --url http://git.example.com --token <registration-token> \
 *                            [--name my-runner] [--labels linux,x64,docker] [--executor shell|docker]
 *   lightgit-runner run      [--config ~/.lightgit-runner.json] [--work /var/lib/lightgit-runner]
 *
 * Executors
 *   shell   steps run on the host with bash/sh/python/node/pwsh
 *   docker  the job runs in `job.container.image` (or actions.default_image);
 *           the workspace is bind-mounted, each step is `docker exec`
 *
 * Protocol (REST, see apps/api/src/actions/routes.ts)
 *   acquire (long poll) -> steps/logs/complete with the per-job token;
 *   log lines are batched and flushed every 500 ms or 64 KiB.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { condition, interpolate } from '@lightgit/shared';

const VERSION = '0.1.0';

/* -------------------------------- logging -------------------------------- */

type Level = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = LEVELS[(process.env.LIGHTGIT_RUNNER_LOG_LEVEL as Level) ?? 'info'] ?? 20;
const jsonLogs = process.env.LIGHTGIT_RUNNER_LOG_FORMAT === 'json' || !process.stdout.isTTY;

function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  if (LEVELS[level] < minLevel) return;
  if (jsonLogs) {
    process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, module: 'runner', msg, ...fields })}\n`);
  } else {
    const extra = Object.keys(fields).length ? ` ${JSON.stringify(fields)}` : '';
    process.stdout.write(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [runner] ${msg}${extra}\n`);
  }
}

/* --------------------------------- config -------------------------------- */

interface RunnerConfig {
  url: string;
  token: string;
  name: string;
  labels: string[];
  executor: 'shell' | 'docker';
}

function args(): { cmd: string; opts: Record<string, string> } {
  const [cmd = 'run', ...rest] = process.argv.slice(2);
  const opts: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i] as string;
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      opts[k as string] = v ?? (rest[i + 1] && !rest[i + 1]!.startsWith('--') ? (rest[++i] as string) : 'true');
    }
  }
  return { cmd, opts };
}

const defaultConfigPath = () => process.env.LIGHTGIT_RUNNER_CONFIG ?? path.join(os.homedir(), '.lightgit-runner.json');

/* ---------------------------------- api ---------------------------------- */

class Api {
  constructor(
    private readonly base: string,
    private readonly runnerToken: string,
  ) {}

  async call<T>(method: string, p: string, body?: unknown, jobToken?: string, opts: { raw?: boolean; timeoutMs?: number } = {}): Promise<{ status: number; data: T | null }> {
    const res = await fetch(`${this.base}/api/v1${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-runner-token': this.runnerToken,
        ...(jobToken ? { 'x-job-token': jobToken } : {}),
        'user-agent': `lightgit-runner/${VERSION}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
    if (res.status === 204) return { status: 204, data: null };
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    return { status: res.status, data: text ? (JSON.parse(text) as T) : null };
  }

  async upload(p: string, file: string, jobToken: string): Promise<void> {
    const st = await stat(file);
    // Node's fetch needs `duplex: 'half'` for streamed request bodies
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(st.size), 'x-runner-token': this.runnerToken, 'x-job-token': jobToken },
      body: createReadStream(file),
      duplex: 'half',
    } as unknown as RequestInit;
    const res = await fetch(`${this.base}/api/v1${p}`, init);
    if (!res.ok) throw new Error(`artifact upload failed: HTTP ${res.status} ${await res.text()}`);
  }
}

/* ------------------------------ job execution ----------------------------- */

interface JobPayload {
  jobId: string;
  runId: string;
  runIndex: number;
  token: string;
  repository: string;
  cloneUrl: string;
  sha: string;
  ref: string;
  workflow: string;
  job: {
    key: string;
    name: string;
    env: Record<string, string>;
    container?: { image: string; env: Record<string, string> };
    outputs: Record<string, string>;
    defaults: { shell?: string; workingDirectory?: string };
    matrix: Record<string, unknown>;
    steps: Array<{ id?: string; name: string; run?: string; uses?: string; with?: Record<string, string>; shell?: string; env: Record<string, string>; if?: string; workingDirectory?: string; continueOnError: boolean; timeoutMinutes?: number }>;
  };
  env: Record<string, string>;
  secrets: Record<string, string>;
  context: Record<string, unknown>;
  timeoutMs: number;
}

class LogSink {
  private buf = '';
  private timer: NodeJS.Timeout | null = null;
  offset = 0;
  cancelled = false;
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: Api,
    private readonly job: JobPayload,
    private readonly mask: (s: string) => string,
  ) {}

  write(text: string): void {
    this.buf += this.mask(text);
    if (this.buf.length > 64 * 1024) void this.flush();
    else if (!this.timer) this.timer = setTimeout(() => void this.flush(), 500);
  }

  line(text: string): void {
    this.write(`${text}\n`);
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const chunk = this.buf;
    this.buf = '';
    if (!chunk) return this.flushing;
    this.flushing = this.flushing.then(async () => {
      try {
        const r = await this.api.call<{ offset: number; cancelled: boolean }>('POST', `/actions/runner/jobs/${this.job.jobId}/logs`, { text: chunk }, this.job.token);
        if (r.data) {
          this.offset = r.data.offset;
          if (r.data.cancelled) this.cancelled = true;
        }
      } catch (err) {
        log('warn', 'failed to upload log chunk', { jobId: this.job.jobId, error: (err as Error).message });
      }
    });
    return this.flushing;
  }
}

/** Kill a step and everything it spawned (steps run in their own process group) */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    child.kill(signal);
  }
}

function safeInterpolate(value: string, ctx: Record<string, unknown>): string {
  try {
    return interpolate(value, ctx);
  } catch {
    return value;
  }
}

function shellCommand(shell: string | undefined): { cmd: string; args: string[]; ext: string } {
  const s = (shell ?? 'bash').trim();
  if (s === 'bash') return { cmd: 'bash', args: ['--noprofile', '--norc', '-eo', 'pipefail', '{0}'], ext: '.sh' };
  if (s === 'sh') return { cmd: 'sh', args: ['-e', '{0}'], ext: '.sh' };
  if (s === 'python') return { cmd: 'python3', args: ['{0}'], ext: '.py' };
  if (s === 'node') return { cmd: 'node', args: ['{0}'], ext: '.js' };
  if (s === 'pwsh') return { cmd: 'pwsh', args: ['-command', ". '{0}'"], ext: '.ps1' };
  // Custom template: "perl {0}"
  const parts = s.split(/\s+/);
  return { cmd: parts[0] as string, args: parts.slice(1).length ? parts.slice(1) : ['{0}'], ext: '' };
}

function parseKeyValueFile(text: string): Record<string, string> {
  // Supports "k=v" lines and the multi-line "k<<EOF ... EOF" syntax
  const out: Record<string, string> = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const heredoc = /^([^=<]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const delim = heredoc[2]!.trim();
      const val: string[] = [];
      i += 1;
      while (i < lines.length && lines[i] !== delim) val.push(lines[i++] as string);
      out[heredoc[1]!.trim()] = val.join('\n');
    } else if (line.includes('=')) {
      const idx = line.indexOf('=');
      out[line.slice(0, idx).trim()] = line.slice(idx + 1);
    }
  }
  return out;
}

class JobRunner {
  private container: string | null = null;
  private containerHasBash = true;
  private cancelCheckBusy = false;
  private current: ChildProcess | null = null;
  private stepOutputs: Record<string, { outputs: Record<string, string>; outcome: string; conclusion: string }> = {};
  private extraEnv: Record<string, string> = {};
  private extraPath: string[] = [];
  private jobOutputs: Record<string, string> = {};

  constructor(
    private readonly api: Api,
    private readonly cfg: RunnerConfig,
    private readonly job: JobPayload,
    private readonly workRoot: string,
  ) {}

  private get workspace(): string {
    return path.join(this.workRoot, this.job.jobId, 'workspace');
  }
  private get tempDir(): string {
    return path.join(this.workRoot, this.job.jobId, 'tmp');
  }

  private masker(): (s: string) => string {
    const values = Object.values(this.job.secrets).filter((v) => v && v.length >= 3).sort((a, b) => b.length - a.length);
    return (s) => values.reduce((acc, v) => acc.split(v).join('***'), s);
  }

  async run(): Promise<void> {
    const sink = new LogSink(this.api, this.job, this.masker());
    const started = Date.now();
    log('info', `job "${this.job.job.name}" started`, { jobId: this.job.jobId, run: this.job.runIndex, repo: this.job.repository, executor: this.cfg.executor });
    const deadline = setTimeout(() => {
      sink.line('##[error]The job exceeded its timeout');
      if (this.current) killTree(this.current, 'SIGKILL');
      this.timedOut = true;
    }, this.job.timeoutMs);
    let status: 'success' | 'failure' | 'cancelled' | 'timed_out' = 'success';
    let exitCode = 0;
    try {
      await mkdir(this.workspace, { recursive: true });
      await mkdir(this.tempDir, { recursive: true });
      sink.line(`LightGit runner ${VERSION} on ${os.hostname()} (${this.cfg.executor} executor)`);
      sink.line(`Job: ${this.job.job.name}   Run: #${this.job.runIndex}   Commit: ${this.job.sha}`);
      if (this.cfg.executor === 'docker') await this.startContainer(sink);

      let jobStatus: 'success' | 'failure' | 'cancelled' = 'success';
      for (let [i, step] of this.job.job.steps.entries()) {
        const number = i + 1;
        const ctxForIf = this.exprContext(jobStatus);
        step = { ...step, name: safeInterpolate(step.name, ctxForIf), ...(step.shell ? { shell: safeInterpolate(step.shell, ctxForIf) } : {}) };
        const shouldRun = condition(step.if, ctxForIf);
        if (!shouldRun || sink.cancelled || this.timedOut) {
          await this.api.call('POST', `/actions/runner/jobs/${this.job.jobId}/steps`, { number, name: step.name, status: 'skipped' }, this.job.token);
          if (step.id) this.stepOutputs[step.id] = { outputs: {}, outcome: 'skipped', conclusion: 'skipped' };
          continue;
        }
        await sink.flush();
        const logOffset = sink.offset;
        await this.api.call('POST', `/actions/runner/jobs/${this.job.jobId}/steps`, { number, name: step.name, status: 'in_progress', logOffset, command: step.run ?? step.uses ?? '' }, this.job.token);
        sink.line(`##[group]${step.name}`);
        let code = 1;
        try {
          code = step.uses?.startsWith('actions/upload-artifact@')
            ? await this.uploadArtifact(step, sink)
            : step.uses
              ? await this.checkout(step, sink)
              : await this.runScript(step, sink);
        } catch (err) {
          sink.line(`##[error]${(err as Error).message}`);
          code = 1;
        }
        if (this.timedOut) code = 124;
        sink.line(`##[endgroup]`);
        const ok = code === 0;
        sink.line(ok ? `Step "${step.name}" completed` : `##[error]Step "${step.name}" failed with exit code ${code}`);
        await sink.flush();
        const outcome = ok ? 'success' : 'failure';
        const conclusion = ok || step.continueOnError ? 'success' : 'failure';
        if (step.id) this.stepOutputs[step.id] = { ...(this.stepOutputs[step.id] ?? { outputs: {} }), outcome, conclusion };
        const r = await this.api.call<{ cancelled: boolean }>(
          'POST',
          `/actions/runner/jobs/${this.job.jobId}/steps`,
          { number, name: step.name, status: outcome, exitCode: code, logOffset, logLength: sink.offset - logOffset },
          this.job.token,
        );
        if (r.data?.cancelled) sink.cancelled = true;
        if (!ok && !step.continueOnError) {
          jobStatus = 'failure';
          exitCode = code;
        }
        if (sink.cancelled) jobStatus = 'cancelled';
      }
      status = this.timedOut ? 'timed_out' : jobStatus;
      // Job outputs are evaluated after all steps
      const exprCtx = this.exprContext(jobStatus);
      for (const [k, v] of Object.entries(this.job.job.outputs)) this.jobOutputs[k] = interpolate(v, exprCtx);
    } catch (err) {
      sink.line(`##[error]${(err as Error).message}`);
      status = 'failure';
      exitCode = 1;
    } finally {
      clearTimeout(deadline);
      await this.stopContainer(sink);
      sink.line(`Job finished: ${status} (${Math.round((Date.now() - started) / 1000)}s)`);
      await sink.flush();
      await this.api.call('POST', `/actions/runner/jobs/${this.job.jobId}/complete`, { status, exitCode, outputs: this.jobOutputs }, this.job.token).catch((err) => log('error', 'failed to report job result', { error: (err as Error).message }));
      await rm(path.join(this.workRoot, this.job.jobId), { recursive: true, force: true }).catch(() => undefined);
      log(status === 'success' ? 'info' : 'warn', `job "${this.job.job.name}" ${status}`, { jobId: this.job.jobId, durationMs: Date.now() - started, exitCode });
    }
  }

  private timedOut = false;

  private exprContext(jobStatus: string): Record<string, unknown> {
    return {
      ...this.job.context,
      secrets: this.job.secrets,
      env: { ...this.job.env, ...this.extraEnv },
      steps: this.stepOutputs,
      job: { status: jobStatus },
      runner: { os: 'Linux', arch: os.arch(), temp: this.tempDir, name: this.cfg.name },
      __status: jobStatus,
      __hashFiles: (patterns: unknown[]) => hashFilesSync(this.workspace, patterns),
    };
  }

  private stepEnv(step: JobPayload['job']['steps'][number], files: { output: string; env: string; path: string; summary: string }): Record<string, string> {
    const ctx = this.exprContext('success');
    const env: Record<string, string> = { ...this.job.env, ...this.extraEnv };
    for (const [k, v] of Object.entries(step.env)) env[k] = interpolate(v, { ...ctx, env });
    return {
      ...env,
      GITHUB_WORKSPACE: this.cfg.executor === 'docker' ? '/workspace' : this.workspace,
      GITHUB_OUTPUT: files.output,
      GITHUB_ENV: files.env,
      GITHUB_PATH: files.path,
      GITHUB_STEP_SUMMARY: files.summary,
      RUNNER_TEMP: this.cfg.executor === 'docker' ? '/runner-tmp' : this.tempDir,
      RUNNER_OS: 'Linux',
      RUNNER_NAME: this.cfg.name,
    };
  }

  private async runScript(step: JobPayload['job']['steps'][number], sink: LogSink): Promise<number> {
    const ctx = this.exprContext('success');
    const script = interpolate(step.run ?? '', ctx);
    const id = randomBytes(6).toString('hex');
    const shell = shellCommand(step.shell ?? this.job.job.defaults.shell ?? (this.container && !this.containerHasBash ? 'sh' : 'bash'));
    const scriptHost = path.join(this.tempDir, `step-${id}${shell.ext}`);
    await writeFile(scriptHost, script);
    await chmod(scriptHost, 0o755);
    const fileNames = { output: `output-${id}`, env: `env-${id}`, path: `path-${id}`, summary: `summary-${id}` };
    for (const f of Object.values(fileNames)) await writeFile(path.join(this.tempDir, f), '');
    const inContainer = this.cfg.executor === 'docker';
    const tmpBase = inContainer ? '/runner-tmp' : this.tempDir;
    const files = { output: `${tmpBase}/${fileNames.output}`, env: `${tmpBase}/${fileNames.env}`, path: `${tmpBase}/${fileNames.path}`, summary: `${tmpBase}/${fileNames.summary}` };
    const env = this.stepEnv(step, files);
    const scriptPath = inContainer ? `/runner-tmp/${path.basename(scriptHost)}` : scriptHost;
    const argv = shell.args.map((a) => a.replace('{0}', scriptPath));
    const wd = interpolate(step.workingDirectory ?? this.job.job.defaults.workingDirectory ?? '.', ctx);
    sink.line(`$ ${script.split('\n')[0]}${script.includes('\n') ? ' ...' : ''}`);

    let child: ChildProcess;
    if (inContainer && this.container) {
      const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      child = spawn('docker', ['exec', '-i', '-w', path.posix.join('/workspace', wd), ...envArgs, this.container, shell.cmd, ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
    } else {
      const extraPath = this.extraPath.length ? `${this.extraPath.join(':')}:` : '';
      child = spawn(shell.cmd, argv, {
        detached: true,
        cwd: path.resolve(this.workspace, wd),
        env: { PATH: `${extraPath}${process.env.PATH ?? ''}`, HOME: process.env.HOME ?? '/tmp', LANG: process.env.LANG ?? 'C.UTF-8', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    this.current = child;
    child.stdout?.on('data', (d: Buffer) => sink.write(this.processCommands(d.toString('utf8'), step)));
    child.stderr?.on('data', (d: Buffer) => sink.write(this.processCommands(d.toString('utf8'), step)));
    const stepTimeout = step.timeoutMinutes ? setTimeout(() => {
      sink.line(`##[error]Step exceeded its timeout of ${step.timeoutMinutes} minute(s)`);
      killTree(child, 'SIGKILL');
    }, step.timeoutMinutes * 60_000) : null;
    let cancelNotified = false;
    const cancelPoll = setInterval(() => {
      if (sink.cancelled) {
        if (!cancelNotified) sink.line('##[error]The job was cancelled');
        cancelNotified = true;
        killTree(child, 'SIGTERM');
        return;
      }
      // Silent steps produce no log traffic, so ask the server explicitly
      if (this.cancelCheckBusy) return;
      this.cancelCheckBusy = true;
      void this.api
        .call<{ cancelled: boolean }>('GET', `/actions/runner/jobs/${this.job.jobId}/state`, undefined, this.job.token)
        .then((r) => {
          if (r.data?.cancelled) sink.cancelled = true;
        })
        .catch(() => undefined)
        .finally(() => {
          this.cancelCheckBusy = false;
        });
    }, 2000);
    const code: number = await new Promise((resolve) => {
      child.on('error', (err) => {
        sink.line(`##[error]${err.message}`);
        resolve(127);
      });
      child.on('close', (c) => resolve(c ?? 1));
    });
    clearInterval(cancelPoll);
    if (stepTimeout) clearTimeout(stepTimeout);
    this.current = null;

    // Collect GITHUB_OUTPUT / GITHUB_ENV / GITHUB_PATH
    const read = async (f: string) => readFile(path.join(this.tempDir, f), 'utf8').catch(() => '');
    const outputs = parseKeyValueFile(await read(fileNames.output));
    if (step.id) this.stepOutputs[step.id] = { outputs: { ...(this.stepOutputs[step.id]?.outputs ?? {}), ...outputs }, outcome: '', conclusion: '' };
    Object.assign(this.extraEnv, parseKeyValueFile(await read(fileNames.env)));
    this.extraPath.unshift(...(await read(fileNames.path)).split('\n').map((l) => l.trim()).filter(Boolean));
    const summary = await read(fileNames.summary);
    if (summary.trim()) sink.line(`##[summary]\n${summary.trim()}`);
    return code;
  }

  /** Workflow commands written to stdout: ::set-output, ::add-mask, ::group etc. */
  private processCommands(text: string, step: JobPayload['job']['steps'][number]): string {
    return text.replace(/^::([a-z-]+)(?: ([^:]*))?::(.*)$/gm, (_m, cmd: string, props: string | undefined, value: string) => {
      if (cmd === 'set-output') {
        const name = /name=([^,]+)/.exec(props ?? '')?.[1];
        if (name && step.id) {
          this.stepOutputs[step.id] = { outputs: { ...(this.stepOutputs[step.id]?.outputs ?? {}), [name]: value }, outcome: '', conclusion: '' };
        }
        return '';
      }
      if (cmd === 'add-mask') {
        if (value.length >= 3) this.job.secrets[`__mask_${Object.keys(this.job.secrets).length}`] = value;
        return '***';
      }
      if (cmd === 'group') return `##[group]${value}`;
      if (cmd === 'endgroup') return '##[endgroup]';
      if (cmd === 'error' || cmd === 'warning' || cmd === 'notice' || cmd === 'debug') return `##[${cmd}]${value}`;
      return _m;
    });
  }

  /** actions/checkout: fetch the run's commit into the workspace */
  private async checkout(step: JobPayload['job']['steps'][number], sink: LogSink): Promise<number> {
    const depth = step.with?.['fetch-depth'] ?? '1';
    const target = path.resolve(this.workspace, step.with?.path ?? '.');
    await mkdir(target, { recursive: true });
    const url = new URL(this.job.cloneUrl);
    url.username = 'x-access-token';
    url.password = this.job.secrets.GITHUB_TOKEN ?? '';
    const git = (argv: string[]) =>
      new Promise<number>((resolve) => {
        const c = spawn('git', argv, { cwd: target, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] });
        c.stdout?.on('data', (d: Buffer) => sink.write(d.toString()));
        c.stderr?.on('data', (d: Buffer) => sink.write(d.toString().split(url.password).join('***')));
        c.on('close', (code) => resolve(code ?? 1));
        c.on('error', () => resolve(127));
      });
    sink.line(`Checking out ${this.job.repository}@${this.job.sha.slice(0, 10)}`);
    const steps: string[][] = [
      ['init', '-q'],
      ['remote', 'add', 'origin', url.toString()],
      ['-c', 'protocol.version=2', 'fetch', '-q', '--no-tags', ...(depth === '0' ? [] : [`--depth=${depth}`]), 'origin', this.job.sha],
      ['checkout', '-q', '--detach', this.job.sha],
      ['remote', 'set-url', 'origin', this.job.cloneUrl],
    ];
    for (const a of steps) {
      const code = await git(a);
      if (code !== 0) return code;
    }
    sink.line(`HEAD is now at ${this.job.sha.slice(0, 10)}`);
    return 0;
  }

  /** actions/upload-artifact: with.name + with.path (a single file or a directory, tarred) */
  private async uploadArtifact(step: JobPayload['job']['steps'][number], sink: LogSink): Promise<number> {
    const ctx = this.exprContext('success');
    const name = interpolate(step.with?.name ?? 'artifact', ctx);
    const rel = interpolate(step.with?.path ?? '', ctx);
    if (!rel) {
      sink.line('##[error]upload-artifact needs "with.path"');
      return 1;
    }
    const src = path.resolve(this.workspace, rel);
    if (!src.startsWith(this.workspace)) {
      sink.line('##[error]artifact path must be inside the workspace');
      return 1;
    }
    let file = src;
    const st = await stat(src).catch(() => null);
    if (!st) {
      sink.line(`##[error]artifact path not found: ${rel}`);
      return step.with?.['if-no-files-found'] === 'ignore' ? 0 : 1;
    }
    if (st.isDirectory()) {
      file = path.join(this.tempDir, `${randomBytes(6).toString('hex')}.tar.gz`);
      const code = await new Promise<number>((resolve) => {
        const c = spawn('tar', ['-czf', file, '-C', src, '.'], { stdio: 'ignore' });
        c.on('close', (x) => resolve(x ?? 1));
        c.on('error', () => resolve(127));
      });
      if (code !== 0) return code;
    }
    await this.api.upload(`/actions/runner/jobs/${this.job.jobId}/artifacts/${encodeURIComponent(name)}`, file, this.job.token);
    sink.line(`Uploaded artifact "${name}" (${(await stat(file)).size} bytes)`);
    return 0;
  }

  private async startContainer(sink: LogSink): Promise<void> {
    const image = this.job.job.container?.image ?? process.env.LIGHTGIT_RUNNER_DEFAULT_IMAGE ?? 'node:22-bookworm-slim';
    const name = `lightgit-job-${this.job.jobId.slice(0, 12)}-${randomBytes(3).toString('hex')}`;
    sink.line(`Starting container ${image}`);
    const envArgs = Object.entries(this.job.job.container?.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const code = await new Promise<number>((resolve) => {
      const c = spawn('docker', ['run', '-d', '--rm', '--name', name, '-v', `${this.workspace}:/workspace`, '-v', `${this.tempDir}:/runner-tmp`, '-w', '/workspace', ...envArgs, '--entrypoint', 'tail', image, '-f', '/dev/null'], { stdio: ['ignore', 'pipe', 'pipe'] });
      c.stderr?.on('data', (d: Buffer) => sink.write(d.toString()));
      c.on('close', (x) => resolve(x ?? 1));
      c.on('error', () => resolve(127));
    });
    if (code !== 0) throw new Error(`failed to start container ${image}`);
    this.container = name;
    // Minimal images (alpine, busybox) ship without bash: fall back to sh
    this.containerHasBash = await new Promise<boolean>((resolve) => {
      const c = spawn('docker', ['exec', name, 'sh', '-c', 'command -v bash'], { stdio: 'ignore' });
      c.on('close', (x) => resolve(x === 0));
      c.on('error', () => resolve(false));
    });
    if (!this.containerHasBash) sink.line('bash is not available in the container; the default shell is sh');
  }

  private async stopContainer(sink: LogSink): Promise<void> {
    if (!this.container) return;
    // Steps run as the image's user (often root): hand the bind-mounted
    // workspace back to the runner user so it can be cleaned up afterwards
    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      const owner = `${process.getuid()}:${process.getgid()}`;
      const code = await new Promise<number>((resolve) => {
        const c = spawn('docker', ['exec', this.container as string, 'chown', '-R', owner, '/workspace', '/runner-tmp'], { stdio: 'ignore' });
        c.on('close', (x) => resolve(x ?? 1));
        c.on('error', () => resolve(127));
      });
      if (code !== 0) log('warn', 'could not restore workspace ownership after a container job', { container: this.container, exitCode: code });
    }
    await new Promise<void>((resolve) => {
      const c = spawn('docker', ['rm', '-f', this.container as string], { stdio: 'ignore' });
      c.on('close', () => resolve());
      c.on('error', () => resolve());
    });
    sink.line(`Container ${this.container} removed`);
    this.container = null;
  }
}

/* hashFiles needs to be synchronous inside the expression evaluator */
function hashFilesSync(root: string, patterns: unknown[]): string {
  const toRe = (p: string) => new RegExp(`^${String(p).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '(?:.*/)?').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.')}$`);
  const res = patterns.map((p) => toRe(String(p)));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (res.some((r) => r.test(path.relative(root, full)))) files.push(full);
    }
  };
  try {
    walk(root);
  } catch {
    return '';
  }
  if (!files.length) return '';
  const h = createHash('sha256');
  for (const f of files.sort()) h.update(createHash('sha256').update(readFileSync(f)).digest());
  return h.digest('hex');
}

/* --------------------------------- main ---------------------------------- */

async function register(opts: Record<string, string>): Promise<void> {
  const url = (opts.url ?? process.env.LIGHTGIT_URL ?? '').replace(/\/+$/, '');
  const token = opts.token ?? process.env.LIGHTGIT_RUNNER_REGISTRATION_TOKEN ?? '';
  if (!url || !token) throw new Error('register needs --url and --token');
  const executor = (opts.executor ?? 'shell') as 'shell' | 'docker';
  const labels = (opts.labels ?? `linux,${os.arch()}${executor === 'docker' ? ',docker' : ''}`).split(',').map((s) => s.trim()).filter(Boolean);
  const name = opts.name ?? os.hostname();
  const res = await fetch(`${url}/api/v1/actions/runner/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, name, labels, executor, version: VERSION, os: process.platform, arch: os.arch() }),
  });
  const body = (await res.json()) as { id?: string; token?: string; error?: { message: string } };
  if (!res.ok || !body.token) throw new Error(`registration failed: ${body.error?.message ?? res.status}`);
  const file = opts.config ?? defaultConfigPath();
  const cfg: RunnerConfig = { url, token: body.token, name, labels, executor };
  await writeFile(file, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  log('info', `runner "${name}" registered`, { id: body.id, labels, executor, config: file });
}

async function runLoop(opts: Record<string, string>): Promise<void> {
  const file = opts.config ?? defaultConfigPath();
  if (!existsSync(file)) throw new Error(`no runner configuration at ${file}; run "lightgit-runner register" first`);
  const cfg = JSON.parse(readFileSync(file, 'utf8')) as RunnerConfig;
  const api = new Api(cfg.url, cfg.token);
  const workRoot = opts.work ?? process.env.LIGHTGIT_RUNNER_WORKDIR ?? path.join(os.tmpdir(), 'lightgit-runner');
  const capacity = Math.max(1, Number(opts.capacity ?? process.env.LIGHTGIT_RUNNER_CAPACITY ?? 1));
  const once = opts.once === 'true';
  await mkdir(workRoot, { recursive: true });
  log('info', `runner "${cfg.name}" started`, { url: cfg.url, labels: cfg.labels, executor: cfg.executor, capacity, workRoot });

  let stopping = false;
  let active = 0;
  const onSignal = (sig: string) => {
    log('info', `received ${sig}, finishing running jobs`);
    stopping = true;
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  const heartbeatMs = Math.max(1000, Number(process.env.LIGHTGIT_RUNNER_HEARTBEAT_MS ?? 10_000));
  const hb = setInterval(() => void api.call('POST', '/actions/runner/heartbeat', { status: active > 0 ? 'active' : 'idle' }).catch(() => undefined), heartbeatMs);

  let backoff = 1000;
  const workers = Array.from({ length: capacity }, async (_v, slot) => {
    while (!stopping) {
      try {
        const res = await api.call<JobPayload>('POST', '/actions/runner/acquire', { waitSeconds: 25 }, undefined, { timeoutMs: 40_000 });
        backoff = 1000;
        if (!res.data) {
          if (once) break;
          continue;
        }
        active += 1;
        try {
          await new JobRunner(api, cfg, res.data, workRoot).run();
        } finally {
          active -= 1;
        }
        if (once) break;
      } catch (err) {
        log('warn', 'cannot reach the server, retrying', { slot, error: (err as Error).message, retryInMs: backoff });
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  });
  await Promise.all(workers);
  clearInterval(hb);
  log('info', 'runner stopped');
}

const { cmd, opts } = args();
const main = cmd === 'register' ? register(opts) : cmd === 'run' ? runLoop(opts) : Promise.reject(new Error(`unknown command "${cmd}" (use register | run)`));
main.catch((err: Error) => {
  log('error', err.message);
  process.exit(1);
});
