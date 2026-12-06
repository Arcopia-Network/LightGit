/**
 * Built-in SSH server (ssh2). Independent of the host's OpenSSH.
 *
 * - Host keys (ed25519 / rsa / ecdsa) are generated on first start under ssh.host_key_dir
 * - Public key authentication only: user SSH keys and repository deploy keys
 * - Supported commands: git-upload-pack, git-receive-pack, git-upload-archive,
 *   git-lfs-authenticate (issues LFS tokens for the HTTP transfer)
 * - Per-IP connection limit, idle and auth timeouts, rate limiting of git commands
 * - Every session is logged (user, key, command, repo, exit code, duration)
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import ssh2, { type Connection, type ServerChannel, type AuthContext } from 'ssh2';
import type { User } from '@lightgit/db';
import { permissionAtLeast, type AuthSubject } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { sshFingerprint } from '../services/keys.js';

const { Server } = ssh2;

type KeyKind = 'ed25519' | 'rsa' | 'ecdsa';

interface SessionIdentity {
  subject: AuthSubject;
  user: User | null;
  keyTitle: string;
  fingerprint: string;
}

/** Load or create the host keys (OpenSSH PEM format) */
export function ensureHostKeys(dir: string, kinds: KeyKind[], log: AppLogger): Buffer[] {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keys: Buffer[] = [];
  for (const kind of kinds) {
    const file = path.join(dir, `ssh_host_${kind}_key`);
    if (!existsSync(file)) {
      // OpenSSH private key format (understood by ssh2 for every key type)
      const pair =
        kind === 'ed25519'
          ? ssh2.utils.generateKeyPairSync('ed25519')
          : kind === 'rsa'
            ? ssh2.utils.generateKeyPairSync('rsa', { bits: 3072 })
            : ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 });
      const pem = pair.private;
      writeFileSync(file, pem, { mode: 0o600 });
      chmodSync(file, 0o600);
      const parsed = ssh2.utils.parseKey(pem);
      const k = Array.isArray(parsed) ? parsed[0] : parsed;
      if (k && !(k instanceof Error)) {
        writeFileSync(`${file}.pub`, `${k.type} ${k.getPublicSSH().toString('base64')} lightgit\n`);
        log.info({ kind, file, fingerprint: sshFingerprint(k.getPublicSSH()) }, `generated SSH host key (${kind})`);
      }
    }
    keys.push(readFileSync(file));
  }
  return keys;
}

/** Parse "git-upload-pack 'owner/repo.git'" style commands */
export function parseGitCommand(command: string): { service: string; owner: string; repo: string } | null {
  const m = /^(git-upload-pack|git-receive-pack|git-upload-archive|git-lfs-authenticate)\s+'?\/?([^'\s]+?)'?(?:\s+(download|upload))?\s*$/.exec(command.trim());
  if (!m) {
    // "git upload-pack" with a space
    const alt = /^git\s+(upload-pack|receive-pack|upload-archive)\s+'?\/?([^'\s]+?)'?\s*$/.exec(command.trim());
    if (!alt) return null;
    return splitPath(`git-${alt[1]}`, alt[2] ?? '');
  }
  const res = splitPath(m[1] ?? '', m[2] ?? '');
  return res && m[3] ? { ...res, service: `${res.service} ${m[3]}` } : res;
}

function splitPath(service: string, p: string): { service: string; owner: string; repo: string } | null {
  const parts = p.replace(/^~?\/*/, '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  return { service, owner: parts[0], repo: parts[1] };
}

export async function startSshServer(ctx: AppContext): Promise<() => Promise<void>> {
  const cfg = ctx.config.ssh;
  const log = moduleLogger(ctx.logger, 'ssh');
  const hostKeys = ensureHostKeys(ctx.paths.sshKeys, cfg.host_key_types as KeyKind[], log);
  const perIp = new Map<string, number>();
  const gitRate = new Map<string, { count: number; reset: number }>();
  // Expired rate-limit windows are pruned so the map cannot grow without bound
  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of gitRate) if (v.reset < now) gitRate.delete(k);
  }, 60_000);
  pruneTimer.unref();
  const MAX_CHANNELS_PER_CONNECTION = 10;

  function rateLimited(ip: string): boolean {
    const now = Date.now();
    const rl = ctx.config.security.rate_limit;
    if (!rl.enabled) return false;
    const e = gitRate.get(ip);
    if (!e || e.reset < now) {
      gitRate.set(ip, { count: 1, reset: now + rl.git_window });
      return false;
    }
    e.count += 1;
    return e.count > rl.git_max;
  }

  async function lookupKey(blob: Buffer): Promise<SessionIdentity | null> {
    const fingerprint = sshFingerprint(blob);
    const userKey = await ctx.prisma.sshKey.findUnique({ where: { fingerprint }, include: { user: true } });
    if (userKey) {
      if (!userKey.user.isActive || userKey.user.deletedAt) return null;
      return {
        subject: { kind: 'sshKey', userId: userKey.userId, isAdmin: userKey.user.isAdmin, keyId: userKey.id },
        user: userKey.user,
        keyTitle: userKey.title,
        fingerprint,
      };
    }
    // Deploy keys are repo-scoped; the repo is checked when the command arrives
    const deploy = await ctx.prisma.deployKey.findFirst({ where: { fingerprint } });
    if (deploy) {
      return { subject: { kind: 'deployKey', repoId: deploy.repoId, keyId: deploy.id, writable: deploy.writable }, user: null, keyTitle: deploy.title, fingerprint };
    }
    return null;
  }

  const server = new Server(
    {
      hostKeys,
      ident: `SSH-2.0-LightGit`,
      ...(cfg.banner ? { banner: cfg.banner } : {}),
    },
    (client: Connection, info) => {
      const ip = info.ip;
      const connId = randomUUID().slice(0, 8);
      const count = (perIp.get(ip) ?? 0) + 1;
      perIp.set(ip, count);
      const clog = log.child({ conn: connId, ip });
      let identity: SessionIdentity | null = null;
      let deployKeys: SessionIdentity[] = [];
      const started = Date.now();

      if (count > cfg.max_connections_per_ip) {
        clog.warn({ connections: count }, 'too many SSH connections from this IP, closing');
        client.end();
      }
      clog.debug({ client: info.header.versions.software }, 'SSH connection opened');

      const authTimer = setTimeout(() => {
        if (!identity) {
          clog.warn('SSH authentication timed out');
          client.end();
        }
      }, cfg.auth_timeout);
      let idleTimer: NodeJS.Timeout | null = null;
      const touch = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          clog.info('SSH connection idle timeout');
          client.end();
        }, cfg.idle_timeout);
      };
      touch();

      client.on('authentication', (actx: AuthContext) => {
        if (actx.method !== 'publickey') {
          actx.reject(['publickey']);
          return;
        }
        const key = actx.key;
        const accepted = cfg.accepted_key_types;
        const algoOk = accepted.includes(key.algo) || (key.algo === 'ssh-rsa' && accepted.some((a) => a.startsWith('rsa-sha2')));
        if (!algoOk) {
          clog.info({ algo: key.algo }, 'SSH key algorithm not accepted');
          actx.reject(['publickey']);
          return;
        }
        void lookupKey(key.data)
          .then((id) => {
            if (!id) {
              clog.info({ user: actx.username, fingerprint: sshFingerprint(key.data) }, 'SSH key not registered');
              actx.reject(['publickey']);
              return;
            }
            if (actx.signature && actx.blob) {
              const parsed = ssh2.utils.parseKey(key.data);
              const pk = Array.isArray(parsed) ? parsed[0] : parsed;
              if (!pk || pk instanceof Error || pk.verify(actx.blob, actx.signature, actx.hashAlgo) !== true) {
                clog.warn({ fingerprint: id.fingerprint }, 'SSH signature verification failed');
                actx.reject(['publickey']);
                return;
              }
              if (id.subject.kind === 'deployKey') deployKeys = [id];
              identity = id;
              clearTimeout(authTimer);
              clog.info(
                { user: id.user?.username ?? null, key: id.keyTitle, fingerprint: id.fingerprint, deployKey: id.subject.kind === 'deployKey' },
                `SSH authenticated: ${id.user ? id.user.username : `deploy key "${id.keyTitle}"`}`,
              );
              if (id.subject.kind === 'sshKey') {
                void ctx.prisma.sshKey.update({ where: { id: id.subject.keyId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
              } else if (id.subject.kind === 'deployKey') {
                void ctx.prisma.deployKey.update({ where: { id: id.subject.keyId }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
              }
              actx.accept();
            } else {
              // Key probe: tell the client this key is acceptable
              actx.accept();
            }
          })
          .catch((err) => {
            clog.error({ err }, 'SSH authentication error');
            actx.reject(['publickey']);
          });
      });

      let channels = 0;
      client.on('ready', () => {
        client.on('session', (acceptSession, rejectSession) => {
          channels += 1;
          if (channels > MAX_CHANNELS_PER_CONNECTION) {
            clog.warn({ channels }, 'too many SSH sessions on one connection');
            rejectSession();
            return;
          }
          const session = acceptSession();
          session.on('pty', (accept) => accept?.());
          session.on('env', (accept, _reject, envInfo) => {
            // Only GIT_PROTOCOL is honoured (protocol v2)
            if (envInfo.key === 'GIT_PROTOCOL') {
              (session as unknown as { gitProtocol?: string }).gitProtocol = envInfo.val;
              accept?.();
            } else {
              _reject?.();
            }
          });
          session.on('shell', (accept) => {
            const ch = accept();
            const who = identity?.user ? identity.user.username : `deploy key "${identity?.keyTitle ?? ''}"`;
            ch.write(`Hi ${who}! You've successfully authenticated, but ${ctx.settings.appName} does not provide shell access.\r\n`);
            ch.exit(0);
            ch.end();
          });
          session.on('exec', (accept, _reject, execInfo) => {
            const ch = accept();
            touch();
            const gitProtocol = (session as unknown as { gitProtocol?: string }).gitProtocol;
            void handleExec(ch, execInfo.command, gitProtocol, clog).catch((err) => {
              clog.error({ err }, 'SSH exec failed');
              writeErr(ch, 'Internal server error');
              ch.exit(1);
              ch.end();
            });
          });
        });
      });

      async function handleExec(ch: ServerChannel, command: string, gitProtocol: string | undefined, slog: AppLogger) {
        const execStarted = Date.now();
        const parsed = parseGitCommand(command);
        if (!parsed) {
          slog.info({ command: command.slice(0, 200) }, 'SSH command rejected');
          return finish(ch, 1, `Unsupported command. Only git operations are allowed.`);
        }
        if (rateLimited(ip)) {
          slog.warn('SSH git rate limit exceeded');
          return finish(ch, 1, 'Rate limit exceeded, try again later');
        }
        const id = identity ?? deployKeys[0];
        if (!id) return finish(ch, 1, 'Not authenticated');

        const [service, lfsOp] = parsed.service.split(' ');
        const wiki = /\.wiki(\.git)?$/i.test(parsed.repo);
        const repoName = parsed.repo.replace(/\.git$/i, '').replace(/\.wiki$/i, '');
        const repo = await ctx.services.repos.find(parsed.owner, repoName);
        const fullName = `${parsed.owner}/${repoName}${wiki ? '.wiki' : ''}`;
        const write = service === 'git-receive-pack' || (service === 'git-lfs-authenticate' && lfsOp === 'upload');
        const meta = { repo: fullName, service, user: id.user?.username ?? null, deployKey: id.subject.kind === 'deployKey' ? id.keyTitle : undefined };

        // Deploy keys may only access their own repository
        let subject = id.subject;
        if (subject.kind === 'deployKey' && repo) {
          const dk = await ctx.prisma.deployKey.findFirst({ where: { fingerprint: id.fingerprint, repoId: repo.id } });
          if (dk) subject = { kind: 'deployKey', repoId: repo.id, keyId: dk.id, writable: dk.writable };
        }
        if (!repo) {
          slog.info(meta, 'SSH: repository not found');
          return finish(ch, 1, `Repository '${parsed.owner}/${parsed.repo}' not found`);
        }
        const perm = await ctx.services.perms.repoPermission(subject, repo);
        const unit = wiki ? 'wiki' : 'code';
        if (!permissionAtLeast(perm.units[unit], write ? 'write' : 'read')) {
          slog.warn({ ...meta, level: perm.units[unit] }, 'SSH: permission denied');
          if (!permissionAtLeast(perm.level, 'read')) return finish(ch, 1, `Repository '${parsed.owner}/${parsed.repo}' not found`);
          const why = repo.isArchived ? 'This repository is archived and read-only' : repo.isMirror ? 'This repository is a mirror' : 'Permission denied';
          return finish(ch, 1, why);
        }

        if (service === 'git-lfs-authenticate') {
          if (!ctx.config.lfs.enabled) return finish(ch, 1, 'Git LFS is disabled on this server');
          const op = lfsOp === 'upload' ? 'upload' : 'download';
          const ttl = ctx.config.lfs.token_ttl;
          const token = ctx.purposeJwt.sign(
            { sub: id.user?.id ?? 'deploy', typ: 'lfs', repo: repo.id, op, ...(subject.kind === 'deployKey' ? { deployKeyId: subject.keyId } : {}) },
            ttl,
          );
          ch.write(
            JSON.stringify({
              href: `${ctx.config.server.base_url}/${repo.owner.username}/${repo.name}.git/info/lfs`,
              header: { Authorization: `Bearer ${token}` },
              expires_in: Math.floor(ttl / 1000),
            }),
          );
          slog.info({ ...meta, op }, 'SSH: issued LFS token');
          return finish(ch, 0);
        }

        if (wiki) await ctx.services.git.storage.ensureWiki(repo.relPath);
        const dir = wiki ? ctx.services.git.storage.wikiPathOf(repo.relPath) : ctx.services.git.storage.pathOf(repo.relPath);
        const env: Record<string, string> = {};
        if (gitProtocol && /^[a-z0-9=:,.\-]+$/i.test(gitProtocol)) env.GIT_PROTOCOL = gitProtocol;
        if (write) {
          Object.assign(
            env,
            ctx.services.git.hookEnv({
              repoId: repo.id,
              userId: id.user?.id ?? null,
              username: id.user?.username ?? `deploy-key:${id.keyTitle}`,
              deployKeyId: subject.kind === 'deployKey' ? subject.keyId : null,
              protocol: 'ssh',
              ip,
              ...(wiki ? { wiki: true } : {}),
            }),
          );
        }
        const sizeArgs = write && ctx.config.git.max_push_size > 0 ? ['-c', `receive.maxInputSize=${ctx.config.git.max_push_size}`] : [];
        const child = ctx.services.git.runner.spawn([...sizeArgs, (service ?? '').replace(/^git-/, ''), dir], { env, timeoutMs: ctx.config.git.timeout * 5 });
        ch.pipe(child.stdin!);
        child.stdin?.on('error', () => undefined);
        child.stdout?.pipe(ch, { end: false });
        child.stderr?.pipe(ch.stderr, { end: false });
        ch.on('data', touch);
        // Long clones send data only server -> client; keep the connection alive
        child.stdout?.on('data', touch);
        child.on('close', (code) => {
          const exit = code ?? 1;
          slog[exit === 0 ? 'info' : 'warn']({ ...meta, code: exit, durationMs: Date.now() - execStarted }, `SSH ${service} ${fullName} finished (${exit})`);
          ch.exit(exit);
          ch.end();
        });
        ch.on('close', () => {
          if (child.exitCode === null) child.kill('SIGTERM');
        });
        return undefined;
      }

      client.on('error', (err) => clog.debug({ err: err.message }, 'SSH client error'));
      client.on('close', () => {
        clearTimeout(authTimer);
        if (idleTimer) clearTimeout(idleTimer);
        const n = (perIp.get(ip) ?? 1) - 1;
        if (n <= 0) perIp.delete(ip);
        else perIp.set(ip, n);
        clog.debug({ durationMs: Date.now() - started, user: identity?.user?.username ?? null }, 'SSH connection closed');
      });
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  log.info(
    { host: cfg.host, port: cfg.port, publicPort: cfg.public_port, hostKeys: cfg.host_key_types },
    `SSH server listening on ${cfg.host}:${cfg.port} (clone: ssh://${cfg.user}@${cfg.domain}:${cfg.public_port}/<owner>/<repo>.git)`,
  );

  return () =>
    new Promise<void>((resolve) => {
      clearInterval(pruneTimer);
      server.close(() => {
        log.info('SSH server closed');
        resolve();
      });
      setTimeout(resolve, 2000).unref();
    });
}

function writeErr(ch: ServerChannel, message: string) {
  ch.stderr.write(`${message}\n`);
}

function finish(ch: ServerChannel, code: number, message?: string) {
  if (message) writeErr(ch, message);
  ch.exit(code);
  ch.end();
}
