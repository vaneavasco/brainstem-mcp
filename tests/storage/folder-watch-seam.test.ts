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

describe('the watcher test seam', () => {
  it('is imported by the watcher itself only', async () => {
    const importers: string[] = [];
    for (const file of await sourceFiles(src)) {
      if (/from '\.\/folder-watch-testing\.ts'/.test(await fs.readFile(file, 'utf8'))) {
        importers.push(path.relative(src, file).split(path.sep).join('/'));
      }
    }
    expect(importers).toEqual(['storage/folder-watch.ts']);
  });

  it('reads the disk through the `fs.promises` object the tests replace, never a named import', async () => {
    // A named import from `node:fs/promises` would escape the tests' spies on `fs.promises`.
    const watcherFiles = (await sourceFiles(path.join(src, 'storage'))).filter((file) =>
      path.basename(file).startsWith('folder-watch'),
    );
    expect(watcherFiles.length).toBeGreaterThan(0);
    for (const file of watcherFiles) {
      const text = await fs.readFile(file, 'utf8');
      expect(text, path.basename(file)).not.toMatch(/from 'node:fs\/promises'/);
      expect(text, path.basename(file)).not.toMatch(
        /import \{[^}]*\b(lstat|readdir|stat)\b[^}]*\} from 'node:fs'/,
      );
    }
  });
});
