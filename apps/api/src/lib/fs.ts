import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Recursively compute directory size in bytes; returns 0 if the directory does not exist */
export async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  await Promise.all(
    entries.map(async (e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        total += await dirSize(full);
      } else if (e.isFile()) {
        try {
          total += (await fs.stat(full)).size;
        } catch {
          /* ignore */
        }
      }
    }),
  );
  return total;
}

/** Assert that child is inside root (prevents path traversal) */
export function assertInside(root: string, child: string): string {
  const r = path.resolve(root);
  const c = path.resolve(child);
  if (c !== r && !c.startsWith(r + path.sep)) {
    throw new Error(`Path escapes root: ${child}`);
  }
  return c;
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true });
}

export async function removePath(p: string): Promise<void> {
  await fs.rm(p, { recursive: true, force: true });
}
