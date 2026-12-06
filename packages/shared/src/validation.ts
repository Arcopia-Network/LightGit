import { RESERVED_NAMES } from './enums.js';

/** Validate user / organization / repository names */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,98}$/;
export const BRANCH_PATTERN = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*@\{)[^\s~^:?*[\\\x00-\x1f\x7f]+$/;

export type NameKind = 'user' | 'repo';

export function validateName(name: string, kind: NameKind): string | null {
  if (!name) return 'Name must not be empty';
  if (!NAME_PATTERN.test(name)) {
    return 'Name may only contain letters, digits, dots, underscores, and hyphens, and must start with a letter or digit';
  }
  if (name === '.' || name === '..') return 'Invalid name';
  if (name.endsWith('.git') || name.endsWith('.wiki') || name.endsWith('.rss') || name.endsWith('.atom')) {
    return 'Name must not end with .git / .wiki / .rss / .atom';
  }
  if (name.startsWith('-') || name.endsWith('.')) return 'Invalid name format';
  if (kind === 'user' && (RESERVED_NAMES as readonly string[]).includes(name.toLowerCase())) {
    return 'This name is reserved by the system';
  }
  return null;
}

export function isValidBranchName(ref: string): boolean {
  if (!ref || ref.length > 255) return false;
  if (ref.endsWith('.') || ref.endsWith('.lock') || ref.endsWith('/')) return false;
  return BRANCH_PATTERN.test(ref);
}

/** Validate a git object SHA (sha1 / sha256, abbreviations allowed) */
export function isValidSha(sha: string, allowAbbrev = true): boolean {
  if (allowAbbrev) return /^[0-9a-f]{7,64}$/i.test(sha);
  return /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha);
}

/** Normalize a path: reject absolute paths, `..`, and paths inside `.git` */
export function sanitizeRepoFilePath(input: string): string | null {
  const normalized = input.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized) return '';
  const parts = normalized.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
    if (part === '.git') return null;
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x1f\x7f]/.test(part)) return null;
  }
  return parts.join('/');
}

export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function isValidEmail(email: string): boolean {
  return EMAIL_PATTERN.test(email) && email.length <= 254;
}
