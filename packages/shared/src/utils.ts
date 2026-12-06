/** Small utility functions shared across packages */

export function parseCsv(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function toCsv(values: readonly string[]): string {
  return Array.from(new Set(values.map((v) => v.trim()).filter(Boolean))).join(',');
}

export function safeJsonParse<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function formatBytes(bytes: number | bigint): string {
  const n = typeof bytes === 'bigint' ? Number(bytes) : bytes;
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const value = n / 1024 ** i;
  return `${value >= 100 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

export function shortSha(sha: string, len = 7): string {
  return sha.slice(0, len);
}

/** Glob pattern matching (supports *, ** and ?), used for branch protection and webhook filtering */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
}

/** Match against multiple patterns and return the most specific one (longest literal prefix) */
export function bestGlobMatch<T extends { pattern: string }>(
  rules: readonly T[],
  value: string,
): T | null {
  let best: T | null = null;
  let bestScore = -1;
  for (const rule of rules) {
    if (!globMatch(rule.pattern, value)) continue;
    const literal = rule.pattern.replace(/[*?].*$/, '').length;
    const score = literal * 1000 + rule.pattern.length;
    if (score > bestScore) {
      best = rule;
      bestScore = score;
    }
  }
  return best;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function unique<T>(items: readonly T[]): T[] {
  return Array.from(new Set(items));
}

export function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

/** Floating-point sort position: insert between two adjacent cards */
export function midPosition(before: number | null, after: number | null): number {
  if (before == null && after == null) return 65536;
  if (before == null) return (after as number) / 2;
  if (after == null) return before + 65536;
  return (before + after) / 2;
}

export function relativeTime(date: Date | string, now = new Date()): string {
  const d = typeof date === 'string' ? new Date(date) : date;
  const diff = Math.floor((now.getTime() - d.getTime()) / 1000);
  const ago = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (diff < 60) return 'just now';
  if (diff < 3600) return ago(Math.floor(diff / 60), 'minute');
  if (diff < 86400) return ago(Math.floor(diff / 3600), 'hour');
  if (diff < 2592000) return ago(Math.floor(diff / 86400), 'day');
  if (diff < 31536000) return ago(Math.floor(diff / 2592000), 'month');
  return ago(Math.floor(diff / 31536000), 'year');
}

export function detectLanguage(filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', mjs: 'javascript',
    cjs: 'javascript', json: 'json', md: 'markdown', mdx: 'mdx', py: 'python',
    rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift',
    c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php',
    sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'fish', ps1: 'powershell',
    yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', xml: 'xml', html: 'html',
    css: 'css', scss: 'scss', sass: 'sass', less: 'less', sql: 'sql', vue: 'vue',
    svelte: 'svelte', dart: 'dart', lua: 'lua', r: 'r', scala: 'scala', ex: 'elixir',
    exs: 'elixir', erl: 'erlang', hs: 'haskell', clj: 'clojure', zig: 'zig',
    proto: 'protobuf', graphql: 'graphql', gql: 'graphql', tf: 'terraform',
    dockerfile: 'dockerfile', makefile: 'makefile', nix: 'nix', prisma: 'prisma',
  };
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile') return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  if (base === '.gitignore' || base === '.dockerignore') return 'gitignore';
  return map[ext] ?? 'text';
}

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svgz', 'pdf', 'zip', 'gz',
  'tar', 'bz2', 'xz', '7z', 'rar', 'exe', 'dll', 'so', 'dylib', 'bin', 'class',
  'jar', 'war', 'o', 'a', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4',
  'avi', 'mov', 'mkv', 'webm', 'wav', 'flac', 'psd', 'ai', 'sketch', 'db', 'sqlite',
]);

export function isBinaryPath(filePath: string): boolean {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export function isImagePath(filePath: string): boolean {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1).toLowerCase();
  return ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif'].includes(ext);
}

export function isMarkdownPath(filePath: string): boolean {
  return /\.(md|markdown|mdown|mkd)$/i.test(filePath);
}

/** Parse closes #123 / fixes #45 references from commit messages */
export interface IssueRef {
  index: number;
  action: 'closes' | 'mention';
  owner?: string;
  repo?: string;
}

const CLOSE_KEYWORDS = /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\b/i;

export function parseIssueReferences(text: string): IssueRef[] {
  const refs: IssueRef[] = [];
  const seen = new Set<string>();
  const re = /(?:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+))?#(\d+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const index = Number(match[3]);
    if (!Number.isFinite(index) || index <= 0) continue;
    const before = text.slice(Math.max(0, match.index - 30), match.index);
    const action: IssueRef['action'] = CLOSE_KEYWORDS.test(before) ? 'closes' : 'mention';
    const key = `${match[1] ?? ''}/${match[2] ?? ''}#${index}:${action}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const ref: IssueRef = { index, action };
    if (match[1]) ref.owner = match[1];
    if (match[2]) ref.repo = match[2];
    refs.push(ref);
  }
  return refs;
}

/** Parse @username mentions */
export function parseMentions(text: string): string[] {
  const out = new Set<string>();
  const re = /(^|[^\w/])@([A-Za-z0-9][A-Za-z0-9._-]{0,98})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[2]) out.add(m[2]);
  }
  return Array.from(out);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
