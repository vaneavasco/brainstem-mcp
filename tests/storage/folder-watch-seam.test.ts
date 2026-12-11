import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const src = path.resolve(import.meta.dirname, '..', '..', 'src');

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(abs)));
    else if (entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

const relOf = (file: string) => path.relative(src, file).split(path.sep).join('/');

/** The watcher modules that may touch the disk, and why. Every other watcher module imports at
 *  most types from `node:fs`. */
const DISK_MODULES: Record<string, string> = {
  'folder-watch-look.ts': 'Reads (every read a job uses) and Identity.compare (its re-reads)',
  'folder-watch-root.ts':
    "the vault path's own looks, which decide whether the vault folder is lost",
  'folder-watch-watches.ts': 'fs.watch, the OS watch itself (the default watchDir)',
};

/** Does `text` import a value (not only types) from `node:fs` or `node:fs/promises`, or load it
 *  some other way? */
function importsFsValue(text: string): boolean {
  if (/\brequire\(\s*['"](node:)?fs(\/promises)?['"]\s*\)/.test(text)) return true;
  if (/\bimport\(\s*['"](node:)?fs(\/promises)?['"]\s*\)/.test(text)) return true;
  const imports = text.matchAll(/^import\s+([^;]*?)\s+from\s+['"](node:)?fs(\/promises)?['"]/gms);
  for (const [, clause] of imports) {
    const what = (clause ?? '').trim();
    if (what.startsWith('type ')) continue;
    const named = what.match(/^\{([^}]*)\}$/s);
    if (!named) return true; // a default or namespace import
    const values = (named[1] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '' && !s.startsWith('type '));
    if (values.length > 0) return true;
  }
  return false;
}

describe('the watcher test seam', () => {
  it('is imported by the watcher itself only, from any path', async () => {
    const importers: string[] = [];
    for (const file of await sourceFiles(src)) {
      const text = await fs.readFile(file, 'utf8');
      if (
        /['"][^'"]*folder-watch-testing(\.ts)?['"]/.test(text) &&
        !file.endsWith('folder-watch-testing.ts')
      ) {
        importers.push(relOf(file));
      }
    }
    expect(importers).toEqual(['storage/folder-watch.ts']);
  });

  it('only the modules meant to touch the disk import a value from node:fs, and none syncs', async () => {
    const watcherFiles = (await sourceFiles(path.join(src, 'storage'))).filter((file) =>
      path.basename(file).startsWith('folder-watch'),
    );
    expect(watcherFiles.length).toBeGreaterThan(10);
    const touching: string[] = [];
    for (const file of watcherFiles) {
      const text = await fs.readFile(file, 'utf8');
      if (importsFsValue(text)) touching.push(path.basename(file));
      // A named import from `node:fs/promises` would escape the tests' spies on `fs.promises`.
      expect(text, path.basename(file)).not.toMatch(/['"](node:)?fs\/promises['"]/);
      expect(text, path.basename(file)).not.toMatch(/\b[a-zA-Z]+Sync\s*\(/);
    }
    expect(touching.sort()).toEqual(Object.keys(DISK_MODULES).sort());
  });
});
