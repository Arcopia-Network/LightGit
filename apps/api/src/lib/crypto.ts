/**
 * Cryptographic primitives: password hashing, random tokens, symmetric encryption, HMAC
 *
 * - Passwords: argon2id (native crypto.argon2 on Node ≥ 24), falling back to scrypt on older versions
 *   Encoding: $argon2id$v=19$m=<mem>,t=<passes>,p=<par>$<salt b64>$<hash b64>
 *            $scrypt$N=<n>,r=<r>,p=<p>$<salt b64>$<hash b64>
 * - Secret fields (TOTP secrets, mirror credentials, Actions secrets, webhook secrets): AES-256-GCM,
 *   key derived from jwt_secret via HKDF, domain-separated from the JWT signing key.
 */
import crypto from 'node:crypto';

export interface PasswordParams {
  memoryCost: number;
  timeCost: number;
  parallelism: number;
}

type Argon2Fn = (
  algorithm: 'argon2id',
  params: {
    message: Buffer | string;
    nonce: Buffer;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
  },
  cb: (err: Error | null, key: Buffer) => void,
) => void;

const nativeArgon2 = (crypto as unknown as { argon2?: Argon2Fn }).argon2;

function argon2Async(password: string, salt: Buffer, p: PasswordParams, len = 32): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!nativeArgon2) {
      reject(new Error('argon2 not available'));
      return;
    }
    nativeArgon2(
      'argon2id',
      {
        message: Buffer.from(password, 'utf8'),
        nonce: salt,
        parallelism: p.parallelism,
        tagLength: len,
        memory: p.memoryCost,
        passes: p.timeCost,
      },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
}

function scryptAsync(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 32, { N: n, r, p, maxmem: 256 * n * r }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function hashPassword(password: string, params: PasswordParams): Promise<string> {
  const salt = crypto.randomBytes(16);
  if (nativeArgon2) {
    const hash = await argon2Async(password, salt, params);
    return `$argon2id$v=19$m=${params.memoryCost},t=${params.timeCost},p=${params.parallelism}$${salt.toString('base64')}$${hash.toString('base64')}`;
  }
  const n = 16384;
  const r = 8;
  const p = 1;
  const hash = await scryptAsync(password, salt, n, r, p);
  return `$scrypt$N=${n},r=${r},p=${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, encoded: string | null | undefined): Promise<boolean> {
  if (!encoded) {
    // Constant time: prevents probing account existence via response timing
    await hashPassword(password, { memoryCost: 8192, timeCost: 1, parallelism: 1 }).catch(() => '');
    return false;
  }
  const parts = encoded.split('$');
  // ['', alg, (v=19), params, salt, hash]
  try {
    if (parts[1] === 'argon2id') {
      const paramStr = parts[3] ?? '';
      const salt = Buffer.from(parts[4] ?? '', 'base64');
      const expected = Buffer.from(parts[5] ?? '', 'base64');
      const kv = Object.fromEntries(paramStr.split(',').map((x) => x.split('=') as [string, string]));
      const actual = await argon2Async(
        password,
        salt,
        { memoryCost: Number(kv.m), timeCost: Number(kv.t), parallelism: Number(kv.p) },
        expected.length,
      );
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    if (parts[1] === 'scrypt') {
      const kv = Object.fromEntries((parts[2] ?? '').split(',').map((x) => x.split('=') as [string, string]));
      const salt = Buffer.from(parts[3] ?? '', 'base64');
      const expected = Buffer.from(parts[4] ?? '', 'base64');
      const actual = await scryptAsync(password, salt, Number(kv.N), Number(kv.r), Number(kv.p));
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
  } catch {
    return false;
  }
  return false;
}

/** Whether hash parameters need upgrading (transparently rehashed on next login after a change) */
export function needsRehash(encoded: string, params: PasswordParams): boolean {
  if (!nativeArgon2) return false;
  if (!encoded.startsWith('$argon2id$')) return true;
  const want = `m=${params.memoryCost},t=${params.timeCost},p=${params.parallelism}`;
  return encoded.split('$')[3] !== want;
}

/* ------------------------------ Randomness & digests ------------------------------ */

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

export function randomBase62(length: number): string {
  const out: string[] = [];
  while (out.length < length) {
    const bytes = crypto.randomBytes(length * 2);
    for (const b of bytes) {
      // Rejection sampling to avoid modulo bias
      if (b < 248) out.push(BASE62[b % 62] as string);
      if (out.length === length) break;
    }
  }
  return out.join('');
}

export function randomHex(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function hmacSha256Hex(secret: string | Buffer, data: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Generate a PAT: <prefix>_<40 base62>, with a 6-char CRC-style checksum to aid secret scanning.
 */
export function generateAccessToken(prefix: string): { token: string; hash: string; last8: string } {
  const body = randomBase62(36);
  const checksum = sha256Hex(body).slice(0, 6);
  const token = `${prefix}_${body}${checksum}`;
  return { token, hash: sha256Hex(token), last8: token.slice(-8) };
}

export function looksLikeAccessToken(value: string, prefix: string): boolean {
  if (!value.startsWith(`${prefix}_`)) return false;
  const rest = value.slice(prefix.length + 1);
  if (rest.length !== 42) return false;
  const body = rest.slice(0, 36);
  return sha256Hex(body).slice(0, 6) === rest.slice(36);
}

/* ------------------------------ Symmetric encryption ------------------------------ */

export class SecretBox {
  private readonly key: Buffer;

  constructor(masterSecret: string, context = 'lightgit:secretbox:v1') {
    this.key = Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(masterSecret), Buffer.from('lightgit'), Buffer.from(context), 32),
    );
  }

  encrypt(plaintext: string): string {
    if (!plaintext) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1.${iv.toString('base64url')}.${enc.toString('base64url')}.${tag.toString('base64url')}`;
  }

  decrypt(payload: string): string {
    if (!payload) return '';
    const [version, ivB, encB, tagB] = payload.split('.');
    if (version !== 'v1' || !ivB || encB === undefined || !tagB) {
      throw new Error('Invalid ciphertext format');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivB, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagB, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(encB, 'base64url')), decipher.final()]).toString('utf8');
  }
}

/** Derive a subkey domain-separated from the master key (JWT, internal hooks, temporary LFS tokens) */
export function deriveKey(masterSecret: string, purpose: string): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(masterSecret), Buffer.from('lightgit'), Buffer.from(purpose), 32),
  );
}
