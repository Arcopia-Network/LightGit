/**
 * Git subprocess runner.
 *
 * All git invocations go through `GitRunner` so that they share:
 *  - the configured git binary and a hardened environment
 *  - per-call timeouts (SIGTERM, then SIGKILL)
 *  - output size caps to protect memory
 *  - structured debug logging (command, cwd, duration, exit code)
 *
 * The runner never uses a shell; arguments are passed verbatim.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export interface GitLogger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const noopLogger: GitLogger = { debug() {}, info() {}, warn() {}, error() {} };

export interface GitRunnerOptions {
  binPath?: string;
  /** Default timeout per command in ms */
  timeoutMs?: number;
  /** Log every command at debug level */
  logCommands?: boolean;
  logger?: GitLogger;
  /** Extra env vars applied to every invocation */
  env?: Record<string, string>;
}

export interface RunOptions {
  cwd?: string;
  /** Data written to stdin */
  input?: string | Buffer;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Max bytes of stdout kept in memory (default 64 MiB) */
  maxBuffer?: number;
  /** Treat these exit codes as success */
  okCodes?: number[];
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  durationMs: number;
}

export class GitError extends Error {
  readonly args: string[];
  readonly code: number;
  readonly stderr: string;
  constructor(args: string[], code: number, stderr: string) {
    const first = stderr.trim().split('\n').filter(Boolean).slice(-3).join(' | ');
    super(`git ${args[0] ?? ''} failed (exit ${code})${first ? `: ${redactArg(first)}` : ''}`);
    this.name = 'GitError';
    this.args = args.map(redactArg);
    this.code = code;
    this.stderr = stderr;
  }
}

/**
 * Environment for git operations between repositories managed by LightGit
 * itself (fork, compare/PR fetch). Paths are server-controlled, so the local
 * file transport is allowed only here; user-supplied URLs never get it.
 */
export const LOCAL_TRANSPORT_ENV: Record<string, string> = { GIT_ALLOW_PROTOCOL: 'file' };

/** Remove credentials embedded in URLs (https://user:pass@host) before logging */
export function redactArg(arg: string): string {
  return arg.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
}

function logArgs(args: string[], max: number): string[] {
  return args.slice(0, max).map(redactArg);
}

/** Arguments that would make git read config from attacker-controlled paths */
const FORBIDDEN_ARG = /^--(upload-pack|receive-pack|exec)=/;

export class GitRunner {
  readonly binPath: string;
  private readonly timeoutMs: number;
  private readonly logCommands: boolean;
  readonly logger: GitLogger;
  private readonly baseEnv: Record<string, string>;

  constructor(opts: GitRunnerOptions = {}) {
    this.binPath = opts.binPath ?? 'git';
    this.timeoutMs = opts.timeoutMs ?? 180_000;
    this.logCommands = opts.logCommands ?? false;
    this.logger = opts.logger ?? noopLogger;
    this.baseEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      LANG: 'C',
      LC_ALL: 'C',
      // Never prompt for credentials or open editors
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'echo',
      GIT_EDITOR: 'true',
      // Ignore user/system config so server behaviour is deterministic
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      // Never allow ext::/fd:: transports or local file:// clones of arbitrary paths
      GIT_ALLOW_PROTOCOL: 'http:https:git:ssh',
      // ssh:// remotes (mirrors) must never prompt or use agent-forwarded identities
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null',
      ...(opts.env ?? {}),
    };
  }

  env(extra?: Record<string, string>): Record<string, string> {
    return { ...this.baseEnv, ...(extra ?? {}) };
  }

  private check(args: string[]): void {
    for (const a of args) {
      if (FORBIDDEN_ARG.test(a)) throw new Error(`Refusing unsafe git argument: ${a}`);
    }
  }

  /** Spawn git with streaming stdio (protocol endpoints, archive downloads) */
  spawn(args: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): ChildProcess {
    this.check(args);
    const started = Date.now();
    const spawnOpts: SpawnOptions = {
      cwd: opts.cwd,
      env: this.env(opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    };
    const child = spawn(this.binPath, args, spawnOpts);
    const timeout = opts.timeoutMs ?? this.timeoutMs;
    let killed = false;
    const timer =
      timeout > 0
        ? setTimeout(() => {
            killed = true;
            this.logger.warn({ args: logArgs(args, 4), timeoutMs: timeout }, 'git process timed out, killing');
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 5000).unref();
          }, timeout)
        : null;
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      if (this.logCommands || code !== 0) {
        const level = code === 0 ? 'debug' : killed ? 'warn' : 'debug';
        this.logger[level](
          { args: logArgs(args, 6), cwd: opts.cwd, code, signal, durationMs: Date.now() - started, streaming: true },
          `git ${args[0]} exited ${code ?? signal}`,
        );
      }
    });
    return child;
  }

  /** Run git to completion, buffering output */
  run(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    this.check(args);
    const started = Date.now();
    const maxBuffer = opts.maxBuffer ?? 64 * 1024 * 1024;
    const timeout = opts.timeoutMs ?? this.timeoutMs;

    return new Promise((resolve, reject) => {
      const child = spawn(this.binPath, args, {
        cwd: opts.cwd,
        env: this.env(opts.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      let stderr = '';
      let overflow = false;
      let timedOut = false;

      const timer =
        timeout > 0
          ? setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
              setTimeout(() => child.kill('SIGKILL'), 5000).unref();
            }, timeout)
          : null;

      (child.stdout as Readable).on('data', (d: Buffer) => {
        if (overflow) return;
        size += d.length;
        if (size > maxBuffer) {
          overflow = true;
          child.kill('SIGTERM');
          return;
        }
        chunks.push(d);
      });
      (child.stderr as Readable).on('data', (d: Buffer) => {
        if (stderr.length < 64 * 1024) stderr += d.toString('utf8');
      });
      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        const durationMs = Date.now() - started;
        const exit = code ?? -1;
        const ok = exit === 0 || (opts.okCodes ?? []).includes(exit);
        if (this.logCommands) {
          this.logger.debug({ args: logArgs(args, 8), cwd: opts.cwd, code: exit, durationMs }, `git ${args[0]} (${durationMs}ms)`);
        }
        if (timedOut) {
          this.logger.warn({ args: logArgs(args, 6), cwd: opts.cwd, timeoutMs: timeout }, 'git command timed out');
          reject(new GitError(args, exit, `timed out after ${timeout}ms`));
          return;
        }
        if (overflow) {
          reject(new GitError(args, exit, `output exceeded ${maxBuffer} bytes`));
          return;
        }
        if (!ok) {
          reject(new GitError(args, exit, stderr));
          return;
        }
        resolve({ code: exit, stdout: Buffer.concat(chunks), stderr, durationMs });
      });

      const stdin = child.stdin as Writable;
      stdin.on('error', () => undefined); // EPIPE when git exits early
      if (opts.input !== undefined) stdin.end(opts.input);
      else stdin.end();
    });
  }

  /** Run and return trimmed stdout as utf-8 */
  async text(args: string[], opts: RunOptions = {}): Promise<string> {
    const res = await this.run(args, opts);
    return res.stdout.toString('utf8');
  }
}
