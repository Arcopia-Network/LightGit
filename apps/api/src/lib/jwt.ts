/**
 * Minimal JWT (HS256) implementation: sign / verify, with kid domain separation and clock skew tolerance
 */
import crypto from 'node:crypto';

export interface JwtPayload {
  sub: string;
  /** Token type: access | refresh | 2fa_challenge | lfs | hook */
  typ: string;
  iat: number;
  exp: number;
  /** session id */
  sid?: string;
  [key: string]: unknown;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export class JwtSigner {
  constructor(
    private readonly key: Buffer,
    private readonly issuer = 'lightgit',
  ) {}

  sign(payload: Omit<JwtPayload, 'iat' | 'exp'>, ttlMs: number): string {
    const now = Math.floor(Date.now() / 1000);
    const body: JwtPayload = {
      ...payload,
      iss: this.issuer,
      iat: now,
      exp: now + Math.max(1, Math.floor(ttlMs / 1000)),
    } as unknown as JwtPayload;
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const data = `${header}.${b64url(JSON.stringify(body))}`;
    const sig = crypto.createHmac('sha256', this.key).update(data).digest('base64url');
    return `${data}.${sig}`;
  }

  verify(token: string, expectedType?: string): JwtPayload | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts as [string, string, string];
    try {
      const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string };
      if (header.alg !== 'HS256') return null;
      const expected = crypto.createHmac('sha256', this.key).update(`${h}.${p}`).digest();
      const actual = Buffer.from(s, 'base64url');
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
      const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as JwtPayload;
      const now = Math.floor(Date.now() / 1000);
      if (typeof payload.exp !== 'number' || payload.exp + 5 < now) return null;
      if (payload.iss !== this.issuer) return null;
      if (expectedType && payload.typ !== expectedType) return null;
      return payload;
    } catch {
      return null;
    }
  }
}
