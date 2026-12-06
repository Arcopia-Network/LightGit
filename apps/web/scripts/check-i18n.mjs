#!/usr/bin/env node
// Static check: every translation key referenced in the source must exist in
// the base locale, and every other locale may only contain keys the base has.
//
// Understands `const t = useTranslations('ns')` / `await getTranslations('ns')`
// bindings and literal `t('key')`, `t.rich('key')`, `rich(t, 'key')` calls.
// Dynamic keys (template literals, variables) cannot be resolved statically and
// are reported as a count only.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const messagesDir = join(root, 'messages');
const base = JSON.parse(readFileSync(join(messagesDir, 'en.json'), 'utf8'));

function flatten(obj, prefix = '', out = new Set()) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') flatten(v, key, out);
    else out.add(key);
  }
  return out;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const known = flatten(base);
const used = new Set();
const missing = [];
let dynamic = 0;

for (const file of walk(join(root, 'src'))) {
  const src = readFileSync(file, 'utf8');
  // A name may be bound to different namespaces in different functions of the
  // same file; each call resolves to the nearest declaration above it.
  const bindings = [];
  for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?(?:useTranslations|getTranslations)\(\s*(?:'([^']*)'|"([^"]*)")?\s*\)/g)) {
    bindings.push({ name: m[1], ns: m[2] ?? m[3] ?? '', at: m.index });
  }
  if (!bindings.length) continue;
  const namespaceAt = (name, index) => {
    let found;
    for (const b of bindings) if (b.name === name && b.at < index) found = b;
    return found?.ns;
  };
  for (const name of new Set(bindings.map((b) => b.name))) {
    const call = new RegExp(`(?:\\b${name}(?:\\.rich|\\.markup|\\.raw|\\.has)?\\(|\\brich\\(\\s*${name}\\s*,)\\s*(['"\`])((?:(?!\\1).)*)\\1`, 'g');
    for (const m of src.matchAll(call)) {
      const ns = namespaceAt(name, m.index);
      if (ns === undefined) continue;
      const literal = m[2];
      if (m[1] === '`' && literal.includes('${')) {
        dynamic++;
        continue;
      }
      const key = ns ? `${ns}.${literal}` : literal;
      used.add(key);
      if (!known.has(key)) {
        const line = src.slice(0, m.index).split('\n').length;
        missing.push(`${relative(root, file)}:${line}  ${key}`);
      }
    }
    // Calls with a non-literal first argument
    const nonLiteral = new RegExp(`\\b${name}\\(\\s*[^'"\`)\\s]`, 'g');
    dynamic += [...src.matchAll(nonLiteral)].length;
  }
}

let extra = 0;
for (const name of readdirSync(messagesDir)) {
  if (name === 'en.json' || !name.endsWith('.json')) continue;
  const keys = flatten(JSON.parse(readFileSync(join(messagesDir, name), 'utf8')));
  for (const k of keys) {
    if (!known.has(k)) {
      console.error(`${name}: key not present in en.json: ${k}`);
      extra++;
    }
  }
}

// Hard-coded user-facing text: literal accessibility / hint attributes and JSX
// text nodes must come from the locale files. Code samples, identifiers and
// symbols are not prose and are skipped.
const hardcoded = [];
const PROSE_ATTRS = /\b(aria-label|placeholder|title|alt|aria-description)=(?:"([^"{}]*)"|'([^'{}]*)')/g;
// What counts as prose depends on where the text appears: a label read by a
// screen reader is always prose, even a single lowercase word; placeholders
// and bare JSX text are often samples (paths, patterns, commands).
const looksLikeSample = (t) => /^(https?:|ssh-|git@)/.test(t) || /[/\\*=@#<>{}$`_]|\.\w|\w\(|,\s*\w+\//.test(t) || /^[A-Z0-9_]+$/.test(t);
const isProse = (text, attr) => {
  const t = text.trim();
  if (!/[A-Za-z]{2}/.test(t)) return false;
  if (attr === 'aria-label' || attr === 'alt' || attr === 'aria-description') return true;
  return !looksLikeSample(t);
};
// Words that are proper nouns or format names, identical in every language
const ALLOWED_TEXT = new Set(['LightGit', 'SSH', 'HTTP', 'HTTPS', 'GPG', 'README', 'API', 'LFS', 'SHA256', 'ZIP', 'TAR.GZ', 'JSON', 'YAML', 'Markdown', 'PostgreSQL', 'MySQL', 'SQLite', 'OK']);
for (const file of walk(join(root, 'src'))) {
  if (!file.endsWith('.tsx')) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/i18n-ignore/.test(line)) return;
    for (const m of line.matchAll(PROSE_ATTRS)) {
      const value = m[2] ?? m[3] ?? '';
      if (isProse(value, m[1]) && !ALLOWED_TEXT.has(value.trim())) hardcoded.push(`${relative(root, file)}:${i + 1}  ${m[1]}="${value}"`);
    }
    // JSX text between tags on one line: >Some words<
    for (const m of line.matchAll(/>([^<>{}]*[A-Za-z][^<>{}]*)<\//g)) {
      const value = m[1].trim();
      if (!value || ALLOWED_TEXT.has(value)) continue;
      // Type parameters and comparisons are not JSX text
      if (/=>|\)\s*$|^\s*[)(,;]/.test(value) || /^[a-z0-9_./:@#*\-]+$/.test(value)) continue;
      if (isProse(value, 'text')) hardcoded.push(`${relative(root, file)}:${i + 1}  text "${value}"`);
    }
    // A line that is only words inside JSX (multi-line text nodes)
    const bare = /^\s+([A-Z][a-z]+(?: [A-Za-z'’]+){1,}[.!?:]?)\s*$/.exec(line);
    if (bare && !ALLOWED_TEXT.has(bare[1])) hardcoded.push(`${relative(root, file)}:${i + 1}  text "${bare[1]}"`);
  });
}

const unused = [...known].filter((k) => !used.has(k));
console.log(`keys: ${known.size} defined, ${used.size} referenced statically, ${dynamic} dynamic call sites, ${unused.length} not referenced statically`);
if (process.argv.includes('--unused')) for (const k of unused) console.log(`unused  ${k}`);
if (missing.length) {
  console.error(`\n${missing.length} missing key(s):`);
  for (const m of missing) console.error(`  ${m}`);
}
if (hardcoded.length) {
  console.error(`\n${hardcoded.length} hard-coded user-facing string(s) (move to messages/en.json, or mark the line with "i18n-ignore" when it is not prose):`);
  for (const h of hardcoded) console.error(`  ${h}`);
}
process.exit(missing.length || extra || hardcoded.length ? 1 : 0);
