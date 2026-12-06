/**
 * Config file writer: persists sections such as [database] to config.toml
 * once /setup completes.
 *
 * Strategy: keep existing content and comments, only replace (or append) the
 * target sections. Section bodies are produced by smol-toml's stringify so the
 * output is always valid TOML.
 */
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'smol-toml';

/**
 * Replace a top-level [section] (including its [section.xxx] sub-tables) in a
 * TOML document, or append it when missing.
 */
export function upsertTomlSection(text: string, section: string, values: Record<string, unknown>, comment?: string): string {
  const body = stringify(values).trim();
  const block = `${comment ? `${comment.split('\n').map((l) => `# ${l}`).join('\n')}\n` : ''}[${section}]\n${body}\n`;

  const lines = text.split('\n');
  const isHeader = (l: string) => /^\s*\[\[?[^\]]+\]\]?\s*(#.*)?$/.test(l);
  const headerName = (l: string) => l.trim().replace(/^\[\[?/, '').replace(/\]\]?.*$/, '').trim();

  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!isHeader(line)) continue;
    const name = headerName(line);
    if (start === -1 && name === section) {
      start = i;
      continue;
    }
    if (start !== -1 && name !== section && !name.startsWith(`${section}.`)) {
      end = i;
      break;
    }
  }

  if (start === -1) {
    const trimmed = text.replace(/\s+$/, '');
    return `${trimmed}${trimmed ? '\n\n' : ''}${block}`;
  }
  // Keep the comment block right before the next header (it belongs to that section)
  let cut = end;
  while (cut - 1 > start && /^\s*(#.*)?$/.test(lines[cut - 1] as string)) cut -= 1;
  const before = lines.slice(0, start).join('\n');
  const after = lines.slice(cut).join('\n');
  return `${before}${before ? '\n' : ''}${block}${after ? `\n${after}` : ''}`;
}

/**
 * Atomically write the config file (temp file + rename). The previous file is
 * backed up as config.toml.bak.
 */
export function writeConfigSections(
  configPath: string,
  sections: Array<{ name: string; values: Record<string, unknown>; comment?: string }>,
  examplePath?: string,
): void {
  let text = '';
  if (existsSync(configPath)) {
    text = readFileSync(configPath, 'utf8');
    copyFileSync(configPath, `${configPath}.bak`);
    chmodSync(`${configPath}.bak`, 0o600);
  } else if (examplePath && existsSync(examplePath)) {
    text = readFileSync(examplePath, 'utf8');
  }
  for (const s of sections) text = upsertTomlSection(text, s.name, s.values, s.comment);
  const tmp = path.join(path.dirname(configPath), `.${path.basename(configPath)}.${process.pid}.tmp`);
  // The file may contain database credentials: owner read/write only
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, configPath);
  chmodSync(configPath, 0o600);
}
