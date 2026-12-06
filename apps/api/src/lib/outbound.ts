/**
 * Outbound request guard (SSRF protection) shared by repository migration,
 * mirrors and webhooks.
 *
 * Resolves the target host and refuses loopback, private (RFC 1918 / ULA),
 * link-local (incl. cloud metadata 169.254.169.254), CGNAT, multicast and
 * unspecified addresses unless the host is explicitly allow-listed.
 */
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { AppError } from '@lightgit/shared';

export interface OutboundPolicy {
  blockPrivate: boolean;
  allowedHosts: string[];
  blockedHosts: string[];
}

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

function inV4(ip: string, cidr: string): boolean {
  const [base = '', bitsStr = '32'] = cidr.split('/');
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}

const V4_BLOCKED = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return V4_BLOCKED.some((c) => inV4(ip, c));
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    // IPv4-mapped (::ffff:a.b.c.d)
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1] as string);
    return (
      lower === '::' ||
      lower === '::1' ||
      lower.startsWith('fc') ||
      lower.startsWith('fd') ||
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb') ||
      lower.startsWith('ff')
    );
  }
  return true;
}

function hostMatches(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase();
  return patterns.some((p) => {
    const pat = p.toLowerCase().trim();
    if (!pat) return false;
    if (pat.startsWith('*.')) return h.endsWith(pat.slice(1)) || h === pat.slice(2);
    if (pat.includes('/') && net.isIPv4(h)) return inV4(h, pat);
    return h === pat;
  });
}

/** Throws when the host may not be contacted under the policy */
export async function assertOutboundHost(hostname: string, policy: OutboundPolicy, what = 'URL'): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '');
  if (!host) throw AppError.unprocessable(`${what} has no host`);
  if (hostMatches(host, policy.blockedHosts)) throw AppError.unprocessable(`${what} host "${host}" is blocked`);
  if (!policy.blockPrivate || hostMatches(host, policy.allowedHosts)) return;
  let addresses: string[];
  if (net.isIP(host)) addresses = [host];
  else {
    try {
      addresses = (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      throw AppError.unprocessable(`${what} host "${host}" cannot be resolved`);
    }
  }
  const bad = addresses.find(isPrivateAddress);
  if (bad) {
    throw AppError.unprocessable(
      `${what} host "${host}" resolves to a private or loopback address (${bad}); ask an administrator to allow-list it`,
    );
  }
}
