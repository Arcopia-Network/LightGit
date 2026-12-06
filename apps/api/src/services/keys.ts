/**
 * SSH / GPG key management.
 *
 * SSH keys: parsed with ssh2's key parser; fingerprint is the OpenSSH SHA256
 * format (`SHA256:<base64 without padding>`). RSA keys below the configured
 * minimum size, DSA keys and unsupported algorithms are rejected.
 *
 * GPG keys: parsed with openpgp. Each signing-capable (sub)key is stored as
 * its own row (linked to the primary key) so commit signatures made by a
 * subkey can be matched by key id.
 */
import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import ssh2 from 'ssh2';

const sshUtils = ssh2.utils;
import * as openpgp from 'openpgp';
import type { DeployKey, GpgKey, SshKey, User } from '@lightgit/db';
import { AppError, AUDIT_ACTIONS } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';

export interface ParsedSshKey {
  /** Normalised "type base64" (comment removed) */
  content: string;
  keyType: string;
  fingerprint: string;
  bits: number;
  comment: string;
}

/** Map ssh2 key types to the names used in `ssh.accepted_key_types` */
const ACCEPTED_ALIASES: Record<string, string[]> = {
  'ssh-rsa': ['ssh-rsa', 'rsa-sha2-256', 'rsa-sha2-512'],
  'ssh-ed25519': ['ssh-ed25519'],
  'ecdsa-sha2-nistp256': ['ecdsa-sha2-nistp256'],
  'ecdsa-sha2-nistp384': ['ecdsa-sha2-nistp384'],
  'ecdsa-sha2-nistp521': ['ecdsa-sha2-nistp521'],
  'sk-ssh-ed25519@openssh.com': ['sk-ssh-ed25519@openssh.com'],
  'sk-ecdsa-sha2-nistp256@openssh.com': ['sk-ecdsa-sha2-nistp256@openssh.com'],
};

export function sshFingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** Read an SSH wire-format string (uint32 length + bytes) */
function readString(buf: Buffer, offset: number): [Buffer, number] {
  const len = buf.readUInt32BE(offset);
  return [buf.subarray(offset + 4, offset + 4 + len), offset + 4 + len];
}

function keyBits(type: string, blob: Buffer): number {
  try {
    if (type === 'ssh-rsa') {
      let off = 0;
      [, off] = readString(blob, off); // type
      [, off] = readString(blob, off); // e
      const [n] = readString(blob, off);
      let bytes = n.length;
      let i = 0;
      while (i < n.length && n[i] === 0) {
        bytes -= 1;
        i += 1;
      }
      const top = n[i] ?? 0;
      return (bytes - 1) * 8 + (32 - Math.clz32(top));
    }
    if (type.includes('ed25519')) return 256;
    const m = /nistp(\d+)/.exec(type);
    if (m) return Number(m[1]);
  } catch {
    /* fall through */
  }
  return 0;
}

export function parseSshPublicKey(raw: string): ParsedSshKey {
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(raw)) {
    throw AppError.unprocessable('This is a private key. Paste the public key (.pub) instead');
  }
  const text = raw.trim().replace(/\r?\n/g, ' ');
  // Accept "type base64 [comment]" and authorized_keys lines with options before the type
  const m = /((?:ssh|ecdsa|sk)-[A-Za-z0-9@.-]+)\s+([A-Za-z0-9+/=]+)(?:\s+(.*))?$/.exec(text);
  if (!m) throw AppError.unprocessable('Invalid SSH public key: expected "<type> <base64> [comment]"');
  const parsed = sshUtils.parseKey(`${m[1]} ${m[2]}`);
  if (parsed instanceof Error) throw AppError.unprocessable(`Invalid SSH public key: ${parsed.message}`);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key) throw AppError.unprocessable('Invalid SSH public key');
  if (key.isPrivateKey()) throw AppError.unprocessable('This is a private key. Paste the public key (.pub) instead');
  const blob = key.getPublicSSH();
  return {
    content: `${key.type} ${blob.toString('base64')}`,
    keyType: key.type,
    fingerprint: sshFingerprint(blob),
    bits: keyBits(key.type, blob),
    comment: (m[3] ?? '').trim(),
  };
}

export class KeyService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'keys');
  }

  /** Parse and enforce the site's key policy */
  validateSshKey(raw: string): ParsedSshKey {
    const key = parseSshPublicKey(raw);
    const accepted = this.ctx.config.ssh.accepted_key_types;
    const aliases = ACCEPTED_ALIASES[key.keyType] ?? [key.keyType];
    if (!aliases.some((a) => accepted.includes(a))) {
      throw AppError.unprocessable(`SSH key type ${key.keyType} is not accepted on this site (accepted: ${accepted.join(', ')})`);
    }
    if (key.keyType === 'ssh-rsa' && key.bits < this.ctx.config.ssh.min_rsa_bits) {
      throw AppError.unprocessable(`RSA keys must be at least ${this.ctx.config.ssh.min_rsa_bits} bits (this key has ${key.bits})`);
    }
    return key;
  }

  /* ------------------------------- user keys ------------------------------ */

  async addUserSshKey(user: User, title: string, raw: string, req: FastifyRequest): Promise<SshKey> {
    const key = this.validateSshKey(raw);
    const taken = await this.ctx.prisma.sshKey.findUnique({ where: { fingerprint: key.fingerprint } });
    if (taken) throw AppError.conflict('This key is already in use');
    const deploy = await this.ctx.prisma.deployKey.findFirst({ where: { fingerprint: key.fingerprint }, select: { id: true } });
    if (deploy) throw AppError.conflict('This key is already used as a deploy key');
    const row = await this.ctx.prisma.sshKey.create({
      data: { userId: user.id, title: title || key.comment || key.keyType, content: key.content, fingerprint: key.fingerprint, keyType: key.keyType, bits: key.bits },
    });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.keyAdd,
      targetType: 'key',
      targetId: row.id,
      targetName: row.title,
      detail: { kind: 'ssh', fingerprint: key.fingerprint, type: key.keyType },
    });
    return row;
  }

  async removeUserSshKey(user: User, id: string, req: FastifyRequest): Promise<void> {
    const key = await this.ctx.prisma.sshKey.findFirst({ where: { id, userId: user.id } });
    if (!key) throw AppError.notFound('SSH key not found');
    await this.ctx.prisma.sshKey.delete({ where: { id } });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.keyRemove,
      targetType: 'key',
      targetId: id,
      targetName: key.title,
      detail: { kind: 'ssh', fingerprint: key.fingerprint },
    });
  }

  async addDeployKey(repoId: string, title: string, raw: string, writable: boolean, req: FastifyRequest): Promise<DeployKey> {
    const key = this.validateSshKey(raw);
    const userKey = await this.ctx.prisma.sshKey.findUnique({ where: { fingerprint: key.fingerprint }, select: { id: true } });
    if (userKey) throw AppError.conflict('This key is already registered as a user SSH key');
    const exists = await this.ctx.prisma.deployKey.findUnique({ where: { repoId_fingerprint: { repoId, fingerprint: key.fingerprint } } });
    if (exists) throw AppError.conflict('This deploy key is already added to the repository');
    const row = await this.ctx.prisma.deployKey.create({
      data: { repoId, title: title || key.comment || 'deploy key', content: key.content, fingerprint: key.fingerprint, keyType: key.keyType, writable },
    });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.keyAdd,
      targetType: 'repo',
      targetId: repoId,
      targetName: row.title,
      detail: { kind: 'deploy', fingerprint: key.fingerprint, writable },
    });
    return row;
  }

  /* -------------------------------- GPG keys ------------------------------ */

  async addGpgKey(user: User, armored: string, req: FastifyRequest): Promise<GpgKey[]> {
    let key: openpgp.Key;
    try {
      key = await openpgp.readKey({ armoredKey: armored.trim() });
    } catch (err) {
      throw AppError.unprocessable(`Invalid GPG public key: ${(err as Error).message}`);
    }
    if (key.isPrivate()) throw AppError.unprocessable('This is a private key. Export the public key with `gpg --armor --export <id>`');

    const primary = key.getKeyID().toHex().toUpperCase();
    const exists = await this.ctx.prisma.gpgKey.findUnique({ where: { keyId: primary } });
    if (exists) throw AppError.conflict('This GPG key is already registered');

    const userIds = key.getUserIDs();
    const emails = Array.from(
      new Set(
        userIds
          .map((u) => /<([^>]+)>/.exec(u)?.[1]?.toLowerCase() ?? (u.includes('@') ? u.trim().toLowerCase() : ''))
          .filter(Boolean),
      ),
    );
    const verifiedEmails = (await this.ctx.prisma.userEmail.findMany({ where: { userId: user.id, isVerified: true } })).map((e) => e.emailLower);
    const matching = emails.filter((e) => verifiedEmails.includes(e));
    if (matching.length === 0) {
      throw AppError.unprocessable(
        `None of the key's email addresses (${emails.join(', ') || 'none'}) match a verified email of your account`,
      );
    }

    const expiration = await key.getExpirationTime().catch(() => null);
    const expiresAt = expiration instanceof Date ? expiration : null;
    const publicArmored = key.armor();
    const capabilities = async (k: openpgp.Key | openpgp.Subkey, isPrimary: boolean) => {
      // A key can sign if openpgp accepts it as a signing key
      try {
        const signing = await key.getSigningKey(k.getKeyID());
        return Boolean(signing);
      } catch {
        return isPrimary ? false : false;
      }
    };

    const rows: GpgKey[] = [];
    await this.ctx.prisma.$transaction(async (tx) => {
      const primaryRow = await tx.gpgKey.create({
        data: {
          userId: user.id,
          keyId: primary,
          fingerprint: key.getFingerprint().toUpperCase(),
          publicKeyArmored: publicArmored,
          emails: emails.join(','),
          canSign: await capabilities(key, true),
          canCertify: true,
          primaryKeyId: null,
          expiresAt,
          verified: true,
        },
      });
      rows.push(primaryRow);
      for (const sub of key.getSubkeys()) {
        const subId = sub.getKeyID().toHex().toUpperCase();
        const subExp = await sub.getExpirationTime().catch(() => null);
        rows.push(
          await tx.gpgKey.create({
            data: {
              userId: user.id,
              keyId: subId,
              fingerprint: sub.getFingerprint().toUpperCase(),
              publicKeyArmored: publicArmored,
              emails: emails.join(','),
              canSign: await capabilities(sub, false),
              canCertify: false,
              primaryKeyId: primary,
              expiresAt: subExp instanceof Date ? subExp : null,
              verified: true,
            },
          }),
        );
      }
    });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.keyAdd,
      targetType: 'key',
      targetId: rows[0]?.id ?? '',
      targetName: primary,
      detail: { kind: 'gpg', keyId: primary, subkeys: rows.length - 1, emails },
    });
    this.logger.info({ user: user.username, keyId: primary, subkeys: rows.length - 1 }, 'GPG key added');
    // Signature states may change for existing commits
    await this.ctx.services.signatures.invalidateForUser(user.id, emails);
    return rows;
  }

  async removeGpgKey(user: User, id: string, req: FastifyRequest): Promise<void> {
    const key = await this.ctx.prisma.gpgKey.findFirst({ where: { id, userId: user.id, primaryKeyId: null } });
    if (!key) throw AppError.notFound('GPG key not found');
    await this.ctx.prisma.gpgKey.deleteMany({ where: { OR: [{ id }, { primaryKeyId: key.keyId }] } });
    await this.ctx.services.audit.fromRequest(req, {
      action: AUDIT_ACTIONS.keyRemove,
      targetType: 'key',
      targetId: id,
      targetName: key.keyId,
      detail: { kind: 'gpg' },
    });
    await this.ctx.services.signatures.invalidateForUser(user.id, key.emails.split(','));
  }
}
