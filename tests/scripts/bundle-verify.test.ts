import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyPackedBundle } from '../../scripts/bundle-pack.ts';
import type { RipgrepAsset } from '../../scripts/ripgrep-vendor.ts';

const assets: readonly RipgrepAsset[] = [
  { target: 'linux-x64', archive: 'a.tar.gz', sha256: '0'.repeat(64), binary: 'rg' },
];

const LICENCES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'].map((n) => `vendor/ripgrep/${n}`);
const enc = (s: string) => new TextEncoder().encode(s);

describe('verifyPackedBundle', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bundle-verify-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function pack(names: string[]): Promise<string> {
    const files: Record<string, Uint8Array> = {};
    for (const n of names) files[n] = enc('x');
    const file = path.join(dir, 'test.mcpb');
    await writeFile(file, zipSync(files));
    return file;
  }

  it('accepts an archive that holds the server, the manifest, the notice and every binary', async () => {
    const file = await pack([
      'dist/stdio-main.js',
      'manifest.json',
      ...LICENCES,
      'vendor/ripgrep/NOTICE.md',
      'vendor/ripgrep/linux-x64/rg',
    ]);
    await expect(verifyPackedBundle(file, assets)).resolves.toBeUndefined();
  });

  it('requires each licence file and names only the missing one', async () => {
    const file = await pack([
      'dist/stdio-main.js',
      'manifest.json',
      'vendor/ripgrep/NOTICE.md',
      'vendor/ripgrep/linux-x64/rg',
      'vendor/ripgrep/COPYING',
      'vendor/ripgrep/UNLICENSE',
    ]);
    const err = await verifyPackedBundle(file, assets).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('vendor/ripgrep/LICENSE-MIT');
    expect((err as Error).message).not.toContain('COPYING');
    expect((err as Error).message).not.toContain('UNLICENSE');
    expect((err as Error).message).not.toContain('NOTICE');
  });

  it('names every missing entry', async () => {
    const file = await pack(['dist/stdio-main.js', 'manifest.json']);
    const err = await verifyPackedBundle(file, assets).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/vendor\/ripgrep\/linux-x64\/rg/);
    expect((err as Error).message).toMatch(/vendor\/ripgrep\/NOTICE\.md/);
  });
});
