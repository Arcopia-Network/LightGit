/**
 * Commit signature verification (GPG and SSH) with a per-repository cache.
 *
 * States:
 *   verified       signature valid, key belongs to a user whose verified email
 *                  matches the committer email
 *   unverified     signature valid but the committer email does not match the key owner
 *   bad_signature  signature does not match the commit content
 *   unknown_key    signed with a key that is not registered on this site
 *   expired        signing key had expired at commit time
 *   unsigned       no signature
 */
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import * as openpgp from 'openpgp';
import ssh2 from 'ssh2';

const sshUtils = ssh2.utils;
import { parseCommitObject, signedPartsOf, type GitCommit, type Repo } from '@lightgit/git-core';
import { parseCsv, type SignatureState } from '@lightgit/shared';
import type { AppContext } from '../context.js';
import { moduleLogger, type AppLogger } from '../lib/logger.js';
import { sshFingerprint } from './keys.js';

export interface SignatureResult {
  state: SignatureState;
  sigType: 'gpg' | 'ssh' | 'none';
  signerKeyId: string;
  signerUserId: string | null;
  signerEmail: string;
  reason: string;
}

const UNSIGNED: SignatureResult = { state: 'unsigned', sigType: 'none', signerKeyId: '', signerUserId: null, signerEmail: '', reason: '' };

/* ------------------------------- SSHSIG -------------------------------- */

function readStr(buf: Buffer, off: number): [Buffer, number] {
  const len = buf.readUInt32BE(off);
  return [buf.subarray(off + 4, off + 4 + len), off + 4 + len];
}

function sshString(b: Buffer | string): Buffer {
  const data = typeof b === 'string' ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, data]);
}

/** DER-encode an ECDSA (r, s) pair given as SSH mpints */
function ecdsaToDer(r: Buffer, s: Buffer): Buffer {
  const int = (x: Buffer) => {
    let v = x;
    while (v.length > 1 && v[0] === 0 && ((v[1] ?? 0) & 0x80) === 0) v = v.subarray(1);
    if ((v[0] ?? 0) & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return Buffer.concat([Buffer.from([0x02, v.length]), v]);
  };
  const body = Buffer.concat([int(r), int(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

export interface SshSigParsed {
  publicKey: Buffer;
  namespace: string;
  hashAlg: string;
  sigAlg: string;
  sigBlob: Buffer;
}

export function parseSshSig(armored: string): SshSigParsed {
  const b64 = armored
    .replace(/-----BEGIN SSH SIGNATURE-----/, '')
    .replace(/-----END SSH SIGNATURE-----/, '')
    .replace(/\s+/g, '');
  const raw = Buffer.from(b64, 'base64');
  if (raw.subarray(0, 6).toString() !== 'SSHSIG') throw new Error('not an SSHSIG blob');
  let off = 6;
  const version = raw.readUInt32BE(off);
  off += 4;
  if (version !== 1) throw new Error(`unsupported SSHSIG version ${version}`);
  let publicKey: Buffer;
  let ns: Buffer;
  let hashAlg: Buffer;
  let sig: Buffer;
  [publicKey, off] = readStr(raw, off);
  [ns, off] = readStr(raw, off);
  [, off] = readStr(raw, off); // reserved
  [hashAlg, off] = readStr(raw, off);
  [sig, off] = readStr(raw, off);
  const [sigAlg, sOff] = readStr(sig, 0);
  const [sigBlob] = readStr(sig, sOff);
  return { publicKey, namespace: ns.toString(), hashAlg: hashAlg.toString(), sigAlg: sigAlg.toString(), sigBlob };
}

/** Verify an SSHSIG over `message` (git uses namespace "git") */
export function verifySshSig(parsed: SshSigParsed, message: Buffer | string): boolean {
  if (parsed.namespace !== 'git') return false;
  const hashName = parsed.hashAlg === 'sha512' ? 'sha512' : parsed.hashAlg === 'sha256' ? 'sha256' : null;
  if (!hashName) return false;
  const digest = createHash(hashName).update(message).digest();
  const signedData = Buffer.concat([Buffer.from('SSHSIG'), sshString('git'), sshString(''), sshString(parsed.hashAlg), sshString(digest)]);

  const key = sshUtils.parseKey(parsed.publicKey);
  if (key instanceof Error) return false;
  const k = Array.isArray(key) ? key[0] : key;
  if (!k) return false;
  const pem = k.getPublicPEM();
  const pub = createPublicKey(pem);

  switch (parsed.sigAlg) {
    case 'ssh-ed25519':
      return cryptoVerify(null, signedData, pub, parsed.sigBlob);
    case 'rsa-sha2-256':
      return cryptoVerify('sha256', signedData, pub, parsed.sigBlob);
    case 'rsa-sha2-512':
      return cryptoVerify('sha512', signedData, pub, parsed.sigBlob);
    case 'ecdsa-sha2-nistp256':
    case 'ecdsa-sha2-nistp384':
    case 'ecdsa-sha2-nistp521': {
      let o = 0;
      let r: Buffer;
      let s: Buffer;
      [r, o] = readStr(parsed.sigBlob, o);
      [s] = readStr(parsed.sigBlob, o);
      const hash = parsed.sigAlg.endsWith('256') ? 'sha256' : parsed.sigAlg.endsWith('384') ? 'sha384' : 'sha512';
      return cryptoVerify(hash, signedData, pub, ecdsaToDer(r, s));
    }
    default:
      return false;
  }
}

/** Tolerated difference between the signer's clock and this server's clock */
const SIGNATURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

/* ------------------------------- service ------------------------------- */

export class SignatureService {
  private readonly logger: AppLogger;

  constructor(private readonly ctx: AppContext) {
    this.logger = moduleLogger(ctx.logger, 'signatures');
  }

  /**
   * Verify one commit. `env` allows reading objects still in the push
   * quarantine. With `cache: true` the result is stored/read from the DB.
   */
  async verifyCommit(repoId: string, sha: string, git: Repo, env?: Record<string, string>, opts: { cache?: boolean } = {}): Promise<SignatureResult> {
    const useCache = opts.cache !== false;
    if (useCache) {
      const cached = await this.ctx.prisma.commitSignature.findUnique({ where: { repoId_sha: { repoId, sha } } });
      if (cached) {
        return {
          state: cached.state as SignatureState,
          sigType: cached.sigType as SignatureResult['sigType'],
          signerKeyId: cached.signerKeyId,
          signerUserId: cached.signerUserId,
          signerEmail: cached.signerEmail,
          reason: cached.reason,
        };
      }
    }
    let raw: string;
    try {
      raw = await git.git.text(['cat-file', 'commit', sha], { cwd: git.dir, ...(env ? { env } : {}) });
    } catch (err) {
      this.logger.warn({ repoId, sha, err: (err as Error).message }, 'cannot read commit for signature verification');
      return { ...UNSIGNED, reason: 'commit not readable' };
    }
    const commit = parseCommitObject(sha, raw);
    const result = await this.verifyParsed(commit);
    if (useCache) await this.store(repoId, sha, result);
    return result;
  }

  async verifyParsed(commit: GitCommit): Promise<SignatureResult> {
    if (!this.ctx.config.security.gpg.enabled) return UNSIGNED;
    const parts = signedPartsOf(commit);
    if (!parts) return UNSIGNED;
    const email = parts.committerEmail.toLowerCase();
    try {
      if (parts.kind === 'gpg') return await this.verifyGpg(parts.signature, parts.payload, email);
      if (parts.kind === 'ssh') return await this.verifySsh(parts.signature, parts.payload, email);
      return { state: 'unknown_key', sigType: 'none', signerKeyId: '', signerUserId: null, signerEmail: email, reason: `unsupported signature type ${parts.kind}` };
    } catch (err) {
      this.logger.debug({ sha: commit.sha, err: (err as Error).message }, 'signature verification error');
      return { state: 'bad_signature', sigType: parts.kind === 'ssh' ? 'ssh' : 'gpg', signerKeyId: '', signerUserId: null, signerEmail: email, reason: (err as Error).message };
    }
  }

  private async ownerMatches(userId: string, email: string): Promise<boolean> {
    const e = await this.ctx.prisma.userEmail.findFirst({ where: { userId, emailLower: email, isVerified: true }, select: { id: true } });
    return Boolean(e);
  }

  private async verifyGpg(armoredSig: string, payload: string, email: string): Promise<SignatureResult> {
    const signature = await openpgp.readSignature({ armoredSignature: armoredSig });
    const issuerIds = signature.getSigningKeyIDs().map((k) => k.toHex().toUpperCase());
    const base = { sigType: 'gpg' as const, signerEmail: email };
    if (issuerIds.length === 0) return { ...base, state: 'bad_signature', signerKeyId: '', signerUserId: null, reason: 'signature has no issuer key id' };

    const keyRow = await this.ctx.prisma.gpgKey.findFirst({ where: { keyId: { in: issuerIds } } });
    if (!keyRow) return { ...base, state: 'unknown_key', signerKeyId: issuerIds[0] ?? '', signerUserId: null, reason: 'key is not registered on this site' };

    // The signature is checked at its own creation time, which is part of the
    // signed data. The committer date must not be used for this: git fixes it
    // before gpg runs, so any delay while signing (passphrase prompt, hardware
    // token touch) or a preserved committer date (rebase) puts the signature
    // "in the future" of the commit and a perfectly good signature would fail.
    // Key expiry is therefore evaluated for the moment the signature was made.
    const createdAt = signature.packets[0]?.created ?? null;
    if (!createdAt) return { ...base, state: 'bad_signature', signerKeyId: keyRow.keyId, signerUserId: keyRow.userId, reason: 'signature has no creation time' };
    if (createdAt.getTime() > Date.now() + SIGNATURE_CLOCK_SKEW_MS) {
      return { ...base, state: 'bad_signature', signerKeyId: keyRow.keyId, signerUserId: keyRow.userId, reason: 'signature creation time is in the future' };
    }

    const publicKey = await openpgp.readKey({ armoredKey: keyRow.publicKeyArmored });
    const message = await openpgp.createMessage({ text: payload, format: 'binary' });
    const res = await openpgp.verify({ message, signature, verificationKeys: publicKey, expectSigned: false, date: createdAt });
    const sig = res.signatures[0];
    let valid = false;
    let reason = '';
    try {
      valid = sig ? Boolean(await sig.verified) : false;
    } catch (err) {
      reason = (err as Error).message;
    }
    if (!valid) {
      const expired = /expired/i.test(reason);
      return { ...base, state: expired ? 'expired' : 'bad_signature', signerKeyId: keyRow.keyId, signerUserId: keyRow.userId, reason: reason || 'signature does not match' };
    }
    const keyEmails = parseCsv(keyRow.emails);
    const match = keyEmails.includes(email) && (await this.ownerMatches(keyRow.userId, email));
    return {
      ...base,
      state: match ? 'verified' : 'unverified',
      signerKeyId: keyRow.primaryKeyId ?? keyRow.keyId,
      signerUserId: keyRow.userId,
      reason: match ? '' : 'committer email does not match a verified email of the key owner',
    };
  }

  private async verifySsh(armoredSig: string, payload: string, email: string): Promise<SignatureResult> {
    const parsed = parseSshSig(armoredSig);
    const fingerprint = sshFingerprint(parsed.publicKey);
    const base = { sigType: 'ssh' as const, signerEmail: email, signerKeyId: fingerprint };
    if (!verifySshSig(parsed, payload)) return { ...base, state: 'bad_signature', signerUserId: null, reason: 'signature does not match' };
    const key = await this.ctx.prisma.sshKey.findUnique({ where: { fingerprint } });
    if (!key) return { ...base, state: 'unknown_key', signerUserId: null, reason: 'key is not registered on this site' };
    const match = await this.ownerMatches(key.userId, email);
    return { ...base, state: match ? 'verified' : 'unverified', signerUserId: key.userId, reason: match ? '' : 'committer email does not match a verified email of the key owner' };
  }

  async store(repoId: string, sha: string, r: SignatureResult): Promise<void> {
    const data = { sigType: r.sigType, state: r.state, signerKeyId: r.signerKeyId, signerUserId: r.signerUserId, signerEmail: r.signerEmail, reason: r.reason.slice(0, 1000), verifiedAt: new Date() };
    await this.ctx.prisma.commitSignature
      .upsert({ where: { repoId_sha: { repoId, sha } }, create: { repoId, sha, ...data }, update: data })
      .catch((err) => this.logger.warn({ err, repoId, sha }, 'failed to cache signature result'));
  }

  /** Batch lookup for commit lists (verifies and caches misses) */
  async forCommits(repoId: string, git: Repo, shas: string[]): Promise<Map<string, SignatureResult>> {
    const out = new Map<string, SignatureResult>();
    if (shas.length === 0) return out;
    const cached = await this.ctx.prisma.commitSignature.findMany({ where: { repoId, sha: { in: shas } } });
    for (const c of cached) {
      out.set(c.sha, { state: c.state as SignatureState, sigType: c.sigType as SignatureResult['sigType'], signerKeyId: c.signerKeyId, signerUserId: c.signerUserId, signerEmail: c.signerEmail, reason: c.reason });
    }
    const missing = shas.filter((s) => !out.has(s));
    if (missing.length) {
      const commits = await git.commitsBySha(missing);
      for (const sha of missing) {
        const c = commits.get(sha);
        if (!c) continue;
        const r = await this.verifyParsed(c);
        out.set(sha, r);
        await this.store(repoId, sha, r);
      }
    }
    return out;
  }

  /** Drop cached results that may change after a key or email change */
  async invalidateForUser(userId: string, emails: string[]): Promise<void> {
    const lower = emails.map((e) => e.toLowerCase()).filter(Boolean);
    const res = await this.ctx.prisma.commitSignature.deleteMany({
      where: { OR: [{ signerUserId: userId }, ...(lower.length ? [{ signerEmail: { in: lower } }] : []), { state: 'unknown_key' }] },
    });
    if (res.count) this.logger.debug({ userId, count: res.count }, 'invalidated cached signature results');
  }
}
