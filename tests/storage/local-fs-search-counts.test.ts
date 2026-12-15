import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SEARCH_PATHS } from '../../src/storage/limits.ts';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import type { Match, SearchOpts } from '../../src/storage/types.ts';
import { VaultError } from '../../src/storage/types.ts';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';

// `searchCounts` is the first of vault_search's two passes when it ranks: for every file with at
// least one matching line, how many matching lines it has. It must agree with what `search`
// returns line by line, and it must refuse exactly what `search` refuses.

const engines: { name: string; ripgrepPath: string | null }[] = [
  { name: 'builtin (JS fallback)', ripgrepPath: null },
  ...(TEST_RIPGREP !== null ? [{ name: 'ripgrep (real binary)', ripgrepPath: TEST_RIPGREP }] : []),
];

let root: string;
let outside: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-counts-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-counts-outside-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['alpha', 'Alpha', 'beta', 'gamma', 'delta', 'beta-gamma', 'ALPHA', 'omega'];

/** A small vault of notes and other text files with a seeded mix of words per line. */
async function seedVault(dir: string): Promise<void> {
  const rand = mulberry32(0xc0ffee);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const files = [
    'a.md',
    'b.md',
    'notes/c.md',
    'notes/d.txt',
    'notes/deep/e.md',
    'boards/f.canvas',
    'g.csv',
    'notes/h.md',
  ];
  for (const file of files) {
    const lines = Array.from({ length: 3 + Math.floor(rand() * 15) }, () =>
      Array.from({ length: 1 + Math.floor(rand() * 4) }, () => pick(WORDS)).join(' '),
    );
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), `${lines.join('\n')}\n`);
  }
}

function perFile(matches: Match[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of matches) out.set(m.path, (out.get(m.path) ?? 0) + 1);
  return out;
}

const sorted = (m: Map<string, number>): [string, number][] =>
  [...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1));

describe.each(engines)('searchCounts ($name)', ({ ripgrepPath }) => {
  it('searchCounts agrees with the number of lines search returns per file', async () => {
    await seedVault(root);
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    const cases: [string, SearchOpts][] = [
      ['alpha', {}],
      ['alpha', { caseSensitive: true }],
      ['beta', { pathPrefix: 'notes' }],
      ['gamma', { paths: ['a.md', 'notes/c.md', 'boards/f.canvas', 'missing.md'] }],
      ['ga.ma|omega', { regex: true }],
      ['be+ta', { regex: true, caseSensitive: true, pathPrefix: 'notes' }],
      ['nothing-matches-this', {}],
    ];
    for (const [query, opts] of cases) {
      const lines = await vault.search(query, { ...opts, limit: 2000 });
      const counts = await vault.searchCounts(query, opts);
      expect(sorted(counts), `${query} ${JSON.stringify(opts)}`).toEqual(sorted(perFile(lines)));
    }
  });

  it('counts lines, not occurrences, and leaves out files without a match', async () => {
    await fs.writeFile(path.join(root, 'one.md'), 'needle needle needle\nplain\nneedle\n');
    await fs.writeFile(path.join(root, 'none.md'), 'plain\n');
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    expect(sorted(await vault.searchCounts('needle', {}))).toEqual([['one.md', 2]]);
  });

  it('a match inside _brainstem/ or a dot folder changes neither the counts nor the totals', async () => {
    await fs.writeFile(path.join(root, 'ok.md'), 'needle\nneedle\n');
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    const before = sorted(await vault.searchCounts('needle', {}));
    const beforeNamed = sorted(await vault.searchCounts('needle', { paths: ['ok.md'] }));

    await fs.mkdir(path.join(root, '_brainstem', 'tx'), { recursive: true });
    await fs.writeFile(path.join(root, '_brainstem', 'tx', 'leaked.md'), 'needle\n');
    await fs.writeFile(path.join(root, '_brainstem', 'state.json'), '{"needle":1}\n');
    await fs.mkdir(path.join(root, '.obsidian'), { recursive: true });
    await fs.writeFile(path.join(root, '.obsidian', 'app.json'), '{"needle":true}\n');
    await fs.mkdir(path.join(root, 'notes', '.hidden'), { recursive: true });
    await fs.writeFile(path.join(root, 'notes', '.hidden', 'x.md'), 'needle\n');
    await fs.writeFile(path.join(root, '.dotfile.md'), 'needle\n');

    expect(before).toEqual([['ok.md', 2]]);
    expect(sorted(await vault.searchCounts('needle', {}))).toEqual(before);
    expect(sorted(await vault.searchCounts('needle', { regex: true }))).toEqual(before);
    expect(
      sorted(
        await vault.searchCounts('needle', {
          paths: [
            'ok.md',
            '_brainstem/tx/leaked.md',
            '_brainstem/state.json',
            '.obsidian/app.json',
            'notes/.hidden/x.md',
            '.dotfile.md',
          ],
        }),
      ),
    ).toEqual(beforeNamed);
  });

  // Symlinks need privileges on Windows.
  it.skipIf(process.platform === 'win32')(
    'a link to the reserved folder or out of the vault is not counted',
    async () => {
      await fs.writeFile(path.join(root, 'ok.md'), 'needle\n');
      await fs.mkdir(path.join(root, '_brainstem'), { recursive: true });
      await fs.writeFile(path.join(root, '_brainstem', 'secret.md'), 'needle\n');
      await fs.writeFile(path.join(outside, 'far.md'), 'needle\n');
      await fs.symlink(path.join(root, '_brainstem'), path.join(root, 'alias'), 'dir');
      await fs.symlink(outside, path.join(root, 'away'), 'dir');
      await fs.symlink(path.join(root, '_brainstem', 'secret.md'), path.join(root, 'file.md'));
      const vault = await LocalFSAdapter.create(root, { ripgrepPath });
      expect(sorted(await vault.searchCounts('needle', {}))).toEqual([['ok.md', 1]]);
      expect(
        sorted(
          await vault.searchCounts('needle', {
            paths: ['ok.md', 'alias/secret.md', 'away/far.md', 'file.md'],
          }),
        ),
      ).toEqual([['ok.md', 1]]);
    },
  );

  it('refuses what search refuses, with the same codes', async () => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    const failure = async (p: Promise<unknown>): Promise<string> => {
      const e = await p.then(() => null).catch((err: unknown) => err);
      expect(e).toBeInstanceOf(VaultError);
      return (e as VaultError).code;
    };
    expect(await failure(vault.searchCounts('  ', {}))).toBe('INVALID_INPUT');
    expect(await failure(vault.searchCounts('x', { pathPrefix: 'missing' }))).toBe('NOT_FOUND');
    expect(await failure(vault.searchCounts('x', { pathPrefix: '_brainstem' }))).toBe(
      await failure(vault.search('x', { pathPrefix: '_brainstem' })),
    );
    const many = Array.from({ length: MAX_SEARCH_PATHS + 1 }, (_, i) => `n${i}.md`);
    expect(await failure(vault.searchCounts('x', { paths: many }))).toBe('INVALID_INPUT');
    expect(await failure(vault.searchCounts('fo(', { regex: true }))).toBe('INVALID_INPUT');
  });

  it('has no limit: every matching file and line is counted', async () => {
    await fs.writeFile(
      path.join(root, 'many.md'),
      `${Array.from({ length: 2500 }, () => 'needle').join('\n')}\n`,
    );
    await fs.writeFile(path.join(root, 'other.md'), 'needle\n');
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    expect(sorted(await vault.searchCounts('needle', {}))).toEqual([
      ['many.md', 2500],
      ['other.md', 1],
    ]);
  });

  it('search with maxPerFile returns at most that many lines of each file, its first ones', async () => {
    await fs.writeFile(
      path.join(root, 'a.md'),
      `${Array.from({ length: 12 }, (_, i) => `needle ${i}`).join('\n')}\n`,
    );
    await fs.writeFile(path.join(root, 'b.md'), 'needle x\nneedle y\n');
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    const hits = await vault.search('needle', {
      paths: ['a.md', 'b.md'],
      maxPerFile: 5,
      limit: 10,
    });
    expect(hits.map((m) => [m.path, m.line])).toEqual([
      ['a.md', 1],
      ['a.md', 2],
      ['a.md', 3],
      ['a.md', 4],
      ['a.md', 5],
      ['b.md', 1],
      ['b.md', 2],
    ]);
  });

  it('modifiedAt gives a file its stat time, null when it is gone, and refuses what exists refuses', async () => {
    await fs.writeFile(path.join(root, 'board.canvas'), '{}');
    const when = new Date('2026-03-04T05:06:07.000Z');
    await fs.utimes(path.join(root, 'board.canvas'), when, when);
    const vault = await LocalFSAdapter.create(root, { ripgrepPath });
    expect(await vault.modifiedAt('board.canvas')).toBe(when.toISOString());
    expect(await vault.modifiedAt('gone.canvas')).toBeNull();
    await fs.mkdir(path.join(root, 'folder'), { recursive: true });
    expect(await vault.modifiedAt('folder')).toBeNull();
    await fs.mkdir(path.join(root, '_brainstem'), { recursive: true });
    await fs.writeFile(path.join(root, '_brainstem', 'x.json'), '{}');
    await expect(vault.modifiedAt('_brainstem/x.json')).rejects.toBeInstanceOf(VaultError);
  });
});

describe.skipIf(TEST_RIPGREP === null)(
  'searchCounts: ripgrep on a note with CRLF line ends',
  () => {
    it('counts $ at the line end, and a pattern that names \\r itself, as search does', async () => {
      await fs.writeFile(path.join(root, 'crlf.md'), 'the end\r\nmiddle\r\nthe end\r\n');
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: TEST_RIPGREP });
      for (const pattern of ['end$', 'end\\r?$', '[\\r]']) {
        const lines = await vault.search(pattern, { regex: true });
        expect(sorted(await vault.searchCounts(pattern, { regex: true })), pattern).toEqual(
          sorted(perFile(lines)),
        );
      }
      expect(sorted(await vault.searchCounts('end$', { regex: true }))).toEqual([['crlf.md', 2]]);
    });
  },
);
