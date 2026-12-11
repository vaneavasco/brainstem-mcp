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
  'folder-watch-shared.ts':
    'fs.watch, the one recursive OS watch on Windows (the default watchTree)',
};

/** The modules among them that take from `node:fs` only `watch`, and nothing else. */
const WATCH_ONLY = ['folder-watch-watches.ts', 'folder-watch-shared.ts'];

/** The values (not types) `text` takes from `node:fs` or `node:fs/promises`, by the name they
 *  have there (`*` for a default, namespace, `require` or dynamic import); empty: none. */
function fsValueImports(text: string): string[] {
  const out: string[] = [];
  if (/\brequire\(\s*['"](node:)?fs(\/promises)?['"]\s*\)/.test(text)) out.push('*');
  if (/\bimport\(\s*['"](node:)?fs(\/promises)?['"]\s*\)/.test(text)) out.push('*');
  const imports = text.matchAll(/^import\s+([^;]*?)\s+from\s+['"](node:)?fs(\/promises)?['"]/gms);
  for (const [, clause] of imports) {
    const what = (clause ?? '').trim();
    if (what.startsWith('type ')) continue;
    const named = what.match(/^\{([^}]*)\}$/s);
    if (!named) {
      out.push('*'); // a default or namespace import
      continue;
    }
    for (const spec of (named[1] ?? '').split(',').map((x) => x.trim())) {
      if (spec !== '' && !spec.startsWith('type ')) out.push(spec.split(/\s+as\s+/)[0] as string);
    }
  }
  return out;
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
      if (fsValueImports(text).length > 0) touching.push(path.basename(file));
      // A named import from `node:fs/promises` would escape the tests' spies on `fs.promises`.
      expect(text, path.basename(file)).not.toMatch(/['"](node:)?fs\/promises['"]/);
      expect(text, path.basename(file)).not.toMatch(/\b[a-zA-Z]+Sync\s*\(/);
    }
    expect(touching.sort()).toEqual(Object.keys(DISK_MODULES).sort());
  });

  it.for(WATCH_ONLY)('%s takes only fs.watch from node:fs, per call', async (file) => {
    const text = await fs.readFile(path.join(src, 'storage', file), 'utf8');
    expect(fsValueImports(text)).toEqual(['watch']);
  });
});
