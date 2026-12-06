/** Parse human-readable units: byte sizes and durations */

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  k: 1024,
  mb: 1024 ** 2,
  m: 1024 ** 2,
  gb: 1024 ** 3,
  g: 1024 ** 3,
  tb: 1024 ** 4,
  t: 1024 ** 4,
};

const DURATION_UNITS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function parseBytes(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid byte count: ${value}`);
    return Math.floor(value);
  }
  const text = value.trim().toLowerCase().replace(/\s+/g, '');
  if (text === '' || text === '0') return 0;
  const match = /^(\d+(?:\.\d+)?)([a-z]*)$/.exec(text);
  if (!match) throw new Error(`Invalid byte size: "${value}" (e.g. 512KB / 32MB / 2GB)`);
  const num = Number(match[1]);
  const unit = match[2] || 'b';
  const factor = BYTE_UNITS[unit];
  if (factor === undefined) throw new Error(`Unknown byte unit: "${unit}"`);
  return Math.floor(num * factor);
}

export function parseDuration(value: string | number): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid duration: ${value}`);
    return Math.floor(value);
  }
  const text = value.trim().toLowerCase().replace(/\s+/g, '');
  if (text === '' || text === '0') return 0;

  // Supports compound forms like 1h30m
  const re = /(\d+(?:\.\d+)?)(ms|[smhdw])/g;
  let total = 0;
  let matched = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const factor = DURATION_UNITS[m[2] as string];
    if (factor === undefined) throw new Error(`Unknown duration unit: "${m[2]}"`);
    total += Number(m[1]) * factor;
    matched += m[0].length;
  }
  if (matched !== text.length) {
    throw new Error(`Invalid duration: "${value}" (e.g. 30s / 15m / 24h / 30d)`);
  }
  return Math.floor(total);
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return '0';
  const parts: string[] = [];
  const units: Array<[string, number]> = [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1000],
  ];
  let rest = ms;
  for (const [suffix, factor] of units) {
    const n = Math.floor(rest / factor);
    if (n > 0) {
      parts.push(`${n}${suffix}`);
      rest -= n * factor;
    }
  }
  if (rest > 0) parts.push(`${rest}ms`);
  return parts.join('');
}
