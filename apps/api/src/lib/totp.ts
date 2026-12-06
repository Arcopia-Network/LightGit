/**
 * RFC 6238 TOTP / RFC 4226 HOTP implementation (no third-party dependencies)
 */
import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(bytes = 20): string {
  return base32Encode(crypto.randomBytes(bytes));
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secret).update(buf).digest();
  const offset = (hmac[hmac.length - 1] as number) & 0x0f;
  const code =
    (((hmac[offset] as number) & 0x7f) << 24) |
    (((hmac[offset + 1] as number) & 0xff) << 16) |
    (((hmac[offset + 2] as number) & 0xff) << 8) |
    ((hmac[offset + 3] as number) & 0xff);
  return (code % 10 ** digits).toString().padStart(digits, '0');
}

export interface TotpOptions {
  periodSeconds?: number;
  digits?: number;
  skew?: number;
  now?: number;
}

export function totp(secretBase32: string, opts: TotpOptions = {}): string {
  const period = opts.periodSeconds ?? 30;
  const counter = Math.floor((opts.now ?? Date.now()) / 1000 / period);
  return hotp(base32Decode(secretBase32), counter, opts.digits ?? 6);
}

/**
 * Verify a TOTP and return the matching time step (for replay protection: a step cannot be reused); returns null on failure
 */
export function verifyTotp(secretBase32: string, code: string, opts: TotpOptions = {}): number | null {
  const normalized = code.replace(/\s+/g, '');
  if (!/^\d{6,8}$/.test(normalized)) return null;
  const period = opts.periodSeconds ?? 30;
  const skew = opts.skew ?? 1;
  const digits = opts.digits ?? normalized.length;
  const secret = base32Decode(secretBase32);
  const current = Math.floor((opts.now ?? Date.now()) / 1000 / period);
  for (let i = -skew; i <= skew; i += 1) {
    const expected = hotp(secret, current + i, digits);
    if (
      expected.length === normalized.length &&
      crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(normalized))
    ) {
      return current + i;
    }
  }
  return null;
}

export function totpUri(params: {
  secret: string;
  account: string;
  issuer: string;
  periodSeconds?: number;
}): string {
  const label = encodeURIComponent(`${params.issuer}:${params.account}`);
  const q = new URLSearchParams({
    secret: params.secret,
    issuer: params.issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: String(params.periodSeconds ?? 30),
  });
  return `otpauth://totp/${label}?${q.toString()}`;
}

/** Recovery code: xxxxx-xxxxx (lowercase hex) */
export function generateRecoveryCodes(count: number): string[] {
  return Array.from({ length: count }, () => {
    const hex = crypto.randomBytes(5).toString('hex');
    return `${hex.slice(0, 5)}-${hex.slice(5)}`;
  });
}

export function normalizeRecoveryCode(code: string): string {
  return code.trim().toLowerCase().replace(/[^0-9a-f]/g, '');
}
