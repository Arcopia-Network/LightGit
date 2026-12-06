/**
 * Parsers for git porcelain/plumbing output.
 */
import type { BlameRange, DiffFile, DiffHunk, DiffLimits, DiffResult, FileStatus, GitCommit, GitSignature } from './types.js';

/** Parse "Name <email> 1700000000 +0100" */
export function parseSignature(raw: string): GitSignature {
  const m = /^(.*?)\s*<([^>]*)>\s*(\d+)\s*([+-]\d{4})?$/.exec(raw.trim());
  if (!m) return { name: raw.trim(), email: '', date: new Date(0).toISOString() };
  return { name: m[1] ?? '', email: m[2] ?? '', date: new Date(Number(m[3]) * 1000).toISOString() };
}

/**
 * Parse a raw commit object (`git cat-file commit <sha>`), including the
 * multi-line gpgsig header used for signature verification.
 */
export function parseCommitObject(sha: string, raw: string): GitCommit {
  const sep = raw.indexOf('\n\n');
  const headerText = sep >= 0 ? raw.slice(0, sep) : raw;
  const message = sep >= 0 ? raw.slice(sep + 2) : '';

  let tree = '';
  const parents: string[] = [];
  let author = parseSignature('');
  let committer = parseSignature('');
  let signature: string | null = null;

  const lines = headerText.split('\n');
  const payloadHeader: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const space = line.indexOf(' ');
    const key = space >= 0 ? line.slice(0, space) : line;
    const value = space >= 0 ? line.slice(space + 1) : '';
    if (key === 'gpgsig' || key === 'gpgsig-sha256') {
      const sigLines = [value];
      while (i + 1 < lines.length && (lines[i + 1] as string).startsWith(' ')) {
        i += 1;
        sigLines.push((lines[i] as string).slice(1));
      }
      if (key === 'gpgsig') signature = sigLines.join('\n');
      continue;
    }
    payloadHeader.push(line);
    if (key === 'tree') tree = value;
    else if (key === 'parent') parents.push(value);
    else if (key === 'author') author = parseSignature(value);
    else if (key === 'committer') committer = parseSignature(value);
  }

  const nl = message.indexOf('\n');
  const title = (nl >= 0 ? message.slice(0, nl) : message).trim();
  const body = nl >= 0 ? message.slice(nl + 1).replace(/^\n+/, '').trimEnd() : '';
  return {
    sha,
    tree,
    parents,
    author,
    committer,
    message: message.trimEnd(),
    title,
    body,
    signature,
    signedPayload: signature ? `${payloadHeader.join('\n')}\n\n${message}` : null,
  };
}

/**
 * Format used with `git log -z --format=...`. Fields separated by \x1f,
 * records terminated by NUL (via -z).
 */
export const LOG_FORMAT = ['%H', '%T', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%B'].join('%x1f');

export function parseLogOutput(out: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of out.split('\0')) {
    if (!record.trim()) continue;
    const f = record.replace(/^\n/, '').split('\x1f');
    if (f.length < 10) continue;
    const message = (f.slice(9).join('\x1f') ?? '').trimEnd();
    const nl = message.indexOf('\n');
    commits.push({
      sha: f[0] as string,
      tree: f[1] as string,
      parents: (f[2] as string).split(' ').filter(Boolean),
      author: { name: f[3] as string, email: f[4] as string, date: new Date(Number(f[5]) * 1000).toISOString() },
      committer: { name: f[6] as string, email: f[7] as string, date: new Date(Number(f[8]) * 1000).toISOString() },
      message,
      title: (nl >= 0 ? message.slice(0, nl) : message).trim(),
      body: nl >= 0 ? message.slice(nl + 1).replace(/^\n+/, '') : '',
      signature: null,
      signedPayload: null,
    });
  }
  return commits;
}

/** Unquote a C-style quoted path from git diff headers */
export function unquotePath(p: string): string {
  if (!p.startsWith('"')) return p;
  const inner = p.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] as string;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    const next = inner[i + 1] as string;
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    const map: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
    bytes.push(map[next] ?? next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripPrefix(p: string, prefix: 'a/' | 'b/'): string {
  const unq = unquotePath(p);
  return unq.startsWith(prefix) ? unq.slice(2) : unq;
}

/** Path from a `--- a/x` / `+++ b/x` line; null for /dev/null */
function diffSidePath(raw: string, prefix: 'a/' | 'b/'): string | null {
  // git appends a TAB after names containing spaces
  const v = raw.replace(/\t$/, '');
  if (v === '/dev/null') return null;
  return stripPrefix(v, prefix);
}

/**
 * Split the `diff --git a/x b/y` header. Unquoted names may contain spaces, so
 * when both sides are unquoted we assume old and new names have equal length
 * (true for everything except renames, whose exact names come from the
 * `rename from/to` lines anyway).
 */
function parseDiffGitHeader(rest: string): [string, string] {
  if (rest.startsWith('"')) {
    const end = rest.indexOf('" ', 1);
    const first = rest.slice(0, end + 1);
    return [stripPrefix(first, 'a/'), stripPrefix(rest.slice(end + 2), 'b/')];
  }
  if (rest.endsWith('"')) {
    const start = rest.lastIndexOf(' "');
    return [stripPrefix(rest.slice(0, start), 'a/'), stripPrefix(rest.slice(start + 1), 'b/')];
  }
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === ' ' && rest.slice(2, half) === rest.slice(half + 3)) {
    return [rest.slice(2, half), rest.slice(half + 3)];
  }
  const sp = rest.indexOf(' b/');
  return [stripPrefix(rest.slice(0, sp), 'a/'), stripPrefix(rest.slice(sp + 1), 'b/')];
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parse unified diff output (`git diff -M --full-index --no-color ...`).
 * Enforces line/file limits to protect memory and the UI.
 */
export function parseUnifiedDiff(text: string, limits: DiffLimits): DiffResult {
  const files: DiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let totalLines = 0;
  let truncated = false;

  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;

  const finishFile = () => {
    if (file) {
      if (hunk) file.hunks.push(hunk);
      totalAdditions += file.additions;
      totalDeletions += file.deletions;
      files.push(file);
    }
    file = null;
    hunk = null;
  };

  const lines = text.split('\n');
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      finishFile();
      if (files.length >= limits.maxFiles) {
        truncated = true;
        break;
      }
      const [oldPath, newPath] = parseDiffGitHeader(line.slice('diff --git '.length));
      file = {
        oldPath,
        newPath,
        status: 'modified',
        oldMode: null,
        newMode: null,
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
        truncated: false,
      };
      continue;
    }
    if (!file) continue;
    const f: DiffFile = file;

    if (!hunk) {
      if (line.startsWith('new file mode ')) {
        f.status = 'added';
        f.newMode = line.slice(14);
      } else if (line.startsWith('deleted file mode ')) {
        f.status = 'deleted';
        f.oldMode = line.slice(18);
      } else if (line.startsWith('old mode ')) {
        f.oldMode = line.slice(9);
        f.status = 'type_changed';
      } else if (line.startsWith('new mode ')) {
        f.newMode = line.slice(9);
      } else if (line.startsWith('rename from ')) {
        f.status = 'renamed';
        f.oldPath = unquotePath(line.slice(12));
      } else if (line.startsWith('rename to ')) {
        f.newPath = unquotePath(line.slice(10));
      } else if (line.startsWith('copy from ')) {
        f.status = 'copied';
        f.oldPath = unquotePath(line.slice(10));
      } else if (line.startsWith('copy to ')) {
        f.newPath = unquotePath(line.slice(8));
      } else if (line.startsWith('index ')) {
        const mode = /\s(\d{6})$/.exec(line);
        if (mode) {
          f.oldMode ??= mode[1] as string;
          f.newMode ??= mode[1] as string;
        }
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        f.isBinary = true;
      } else if (line.startsWith('--- ')) {
        // Authoritative paths (the diff --git header is ambiguous for names with spaces)
        const p = diffSidePath(line.slice(4), 'a/');
        if (p !== null) f.oldPath = p;
      } else if (line.startsWith('+++ ')) {
        const p = diffSidePath(line.slice(4), 'b/');
        if (p !== null) f.newPath = p;
      }
    }

    const hm = HUNK_RE.exec(line);
    if (hm) {
      if (hunk) f.hunks.push(hunk);
      oldNo = Number(hm[1]);
      newNo = Number(hm[3]);
      hunk = {
        header: line,
        oldStart: oldNo,
        oldLines: hm[2] === undefined ? 1 : Number(hm[2]),
        newStart: newNo,
        newLines: hm[4] === undefined ? 1 : Number(hm[4]),
        lines: [],
      };
      continue;
    }
    if (!hunk) continue;
    const h: DiffHunk = hunk;

    const marker = line[0];
    if (marker !== '+' && marker !== '-' && marker !== ' ' && marker !== '\\') continue;

    if (marker === '+') f.additions += 1;
    if (marker === '-') f.deletions += 1;

    if (f.truncated) continue;
    totalLines += 1;
    if (totalLines > limits.maxLines) {
      f.truncated = true;
      truncated = true;
      continue;
    }
    let content = line.slice(1);
    if (content.length > limits.maxLineChars) content = `${content.slice(0, limits.maxLineChars)}…`;

    if (marker === '+') {
      h.lines.push({ type: 'add', content, oldLine: null, newLine: newNo });
      newNo += 1;
    } else if (marker === '-') {
      h.lines.push({ type: 'del', content, oldLine: oldNo, newLine: null });
      oldNo += 1;
    } else if (marker === ' ') {
      h.lines.push({ type: 'context', content, oldLine: oldNo, newLine: newNo });
      oldNo += 1;
      newNo += 1;
    } else {
      h.lines.push({ type: 'meta', content: line, oldLine: null, newLine: null });
    }
  }
  finishFile();

  for (const f of files) {
    if (f.status === 'added') f.oldPath = f.newPath;
    if (f.status === 'deleted') f.newPath = f.oldPath;
    if (f.status === 'type_changed' && f.oldMode === f.newMode) f.status = 'modified';
  }
  return { files, totalAdditions, totalDeletions, truncated };
}

/** Map `git diff --name-status` letters */
export function statusFromLetter(letter: string): FileStatus {
  switch (letter[0]) {
    case 'A':
      return 'added';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type_changed';
    default:
      return 'modified';
  }
}

/** Parse `git blame --porcelain` output into ranges of consecutive lines from the same commit */
export function parseBlamePorcelain(text: string): BlameRange[] {
  const ranges: BlameRange[] = [];
  const meta = new Map<string, { author: string; mail: string; time: number; summary: string }>();
  const lines = text.split('\n');
  let i = 0;
  while (i < lines.length) {
    const header = lines[i] as string;
    const hm = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: (\d+))?$/.exec(header);
    if (!hm) {
      i += 1;
      continue;
    }
    const sha = hm[1] as string;
    const finalLine = Number(hm[3]);
    i += 1;
    const info = meta.get(sha) ?? { author: '', mail: '', time: 0, summary: '' };
    while (i < lines.length && !(lines[i] as string).startsWith('\t')) {
      const l = lines[i] as string;
      const sp = l.indexOf(' ');
      const k = sp >= 0 ? l.slice(0, sp) : l;
      const v = sp >= 0 ? l.slice(sp + 1) : '';
      if (k === 'author') info.author = v;
      else if (k === 'author-mail') info.mail = v.replace(/^<|>$/g, '');
      else if (k === 'author-time') info.time = Number(v);
      else if (k === 'summary') info.summary = v;
      i += 1;
    }
    meta.set(sha, info);
    const content = (lines[i] ?? '\t').slice(1);
    i += 1;

    const last = ranges[ranges.length - 1];
    const lastLine = last ? last.lines[last.lines.length - 1] : undefined;
    if (last && last.sha === sha && lastLine && lastLine.lineNo === finalLine - 1) {
      last.lines.push({ lineNo: finalLine, content });
    } else {
      ranges.push({
        sha,
        author: { name: info.author, email: info.mail, date: new Date(info.time * 1000).toISOString() },
        summary: info.summary,
        startLine: finalLine,
        lines: [{ lineNo: finalLine, content }],
      });
    }
  }
  return ranges;
}
