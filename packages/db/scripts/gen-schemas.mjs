#!/usr/bin/env node
/**
 * Derive the PostgreSQL and MySQL Prisma schemas from schema.prisma
 * (SQLite dialect, the single source of truth).
 *
 *   node scripts/gen-schemas.mjs          write schema.postgres.prisma / schema.mysql.prisma
 *   node scripts/gen-schemas.mjs --check  fail if the derived files are stale (CI)
 *
 * Rules:
 *   - datasource.provider       -> postgresql / mysql
 *   - generator.output          -> ../generated/<postgres|mysql>
 *   - `// @mysql:<Type>` marker -> MySQL: @db.<Type>; other dialects: marker removed
 *   - literal defaults on MySQL TEXT/MEDIUMTEXT columns, @default("x")
 *       -> @default(dbgenerated("('x')"))  (expression defaults, MySQL 8.0.13+)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '../prisma');
const source = readFileSync(path.join(dir, 'schema.prisma'), 'utf8');

const HEADER = (target) =>
  `// ===========================================================================\n` +
  `//  GENERATED FILE (${target}) - DO NOT EDIT\n` +
  `//  Source: schema.prisma    Regenerate: pnpm --filter @lightgit/db gen:schemas\n` +
  `// ===========================================================================\n\n`;

const TEXT_TYPES = new Set(['Text', 'MediumText', 'LongText', 'TinyText']);

function escapeSqlLiteral(v) {
  return v.replace(/\\/g, '\\\\').replace(/'/g, "''");
}

function transform(target) {
  const provider = target === 'postgres' ? 'postgresql' : 'mysql';
  let out = source
    .replace(/(datasource db \{[^}]*provider\s*=\s*)"sqlite"/, `$1"${provider}"`)
    .replace(/(generator client \{[^}]*output\s*=\s*)"[^"]*"/, `$1"../generated/${target}"`);

  out = out
    .split('\n')
    .map((line) => {
      const m = /^(.*?)\s*\/\/ @mysql:([A-Za-z]+(?:\(\d+\))?)(.*)$/.exec(line);
      if (!m) return line;
      let [, code, nativeType, rest] = m;
      const comment = rest.trim() ? `  // ${rest.trim()}` : '';
      if (target !== 'mysql') return `${code}${comment}`;

      const baseType = nativeType.replace(/\(.*\)$/, '');
      if (TEXT_TYPES.has(baseType)) {
        code = code.replace(/@default\("((?:[^"\\]|\\.)*)"\)/, (_all, lit) => {
          const value = lit.replace(/\\"/g, '"');
          return `@default(dbgenerated("('${escapeSqlLiteral(value).replace(/"/g, '\\"')}')"))`;
        });
      }
      return `${code} @db.${nativeType}${comment}`;
    })
    .join('\n');

  return HEADER(target) + out;
}

const check = process.argv.includes('--check');
let stale = false;
for (const target of ['postgres', 'mysql']) {
  const file = path.join(dir, `schema.${target}.prisma`);
  const next = transform(target);
  if (check) {
    let cur = '';
    try {
      cur = readFileSync(file, 'utf8');
    } catch {
      /* missing */
    }
    if (cur !== next) {
      console.error(`x ${path.basename(file)} is stale, run gen:schemas`);
      stale = true;
    }
  } else {
    writeFileSync(file, next);
    console.log(`generated ${path.relative(process.cwd(), file)}`);
  }
}
if (stale) process.exit(1);
