import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SEARCH_PATHS, SEARCH_COUNT_READ_CONCURRENCY } from '../../src/storage/limits.ts';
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

describe('searchCounts: the builtin engine reads with bounded concurrency', () => {
  // The adapter resolves its root with realpath and reads files by that spelling (macOS /var is
  // /private/var, a Windows runner's temp path may hold an 8.3 short name), so the spy matches
  // on the real path, not on what mkdtemp returned.
  let realRoot: string;
  beforeEach(async () => {
    realRoot = await fs.realpath(root);
  });

  /** Wraps `fs.promises.readFile` for files under the vault: records each read, how many are in
   *  flight at once, and fails the reads of `failing` the way an unreadable file fails. */
  function watchReads(failing: Set<string> = new Set()) {
    const real = fs.readFile.bind(fs);
    const seen = { reads: [] as string[], inFlight: 0, maxInFlight: 0 };
    const spy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      file: Parameters<typeof fs.readFile>[0],
      ...rest: unknown[]
    ) => {
      const abs = String(file);
      if (!abs.startsWith(realRoot)) return await real(file, ...(rest as []));
      const rel = path.relative(realRoot, abs).split(path.sep).join('/');
      seen.reads.push(rel);
      seen.inFlight += 1;
      seen.maxInFlight = Math.max(seen.maxInFlight, seen.inFlight);
      try {
        // long enough for the other reads of a pool to start
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (failing.has(rel)) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return await real(file, ...(rest as []));
      } finally {
        seen.inFlight -= 1;
      }
    }) as typeof fs.readFile);
    return { seen, restore: () => spy.mockRestore() };
  }

  /** Files whose names sort the same way however they are compared, with a varying number of
   *  matching lines, some with none, and one that is not a text file. */
  async function seedMany(n: number): Promise<string[]> {
    const names: string[] = [];
    await fs.mkdir(path.join(root, 'f'), { recursive: true });
    for (let i = 0; i < n; i += 1) {
      const name = `f/${String(i).padStart(3, '0')}.md`;
      names.push(name);
      const body = Array.from({ length: i % 4 }, () => 'needle').join('\n');
      await fs.writeFile(path.join(root, ...name.split('/')), `plain\n${body}\n`);
    }
    await fs.writeFile(path.join(root, 'f', 'picture.png'), 'needle\n');
    return names;
  }

  /** The answer of the one-at-a-time engine: the listing order, one count per file. */
  async function sequentialAnswer(vault: LocalFSAdapter, skip: Set<string>) {
    const lines = perFile(await vault.search('needle', { limit: 2000 }));
    const listed = (
      await vault.list('', { depth: Number.POSITIVE_INFINITY, includeDirs: false })
    ).map((e) => e.path);
    return listed
      .filter((p) => lines.has(p) && !skip.has(p))
      .map((p) => [p, lines.get(p)] as [string, number]);
  }

  it('reads more than one file at a time, never more than the limit', async () => {
    const names = await seedMany(SEARCH_COUNT_READ_CONCURRENCY * 3);
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    const { seen, restore } = watchReads();
    try {
      await vault.searchCounts('needle', {});
    } finally {
      restore();
    }
    // a spy that matched no path at all must not pass for "no concurrency"
    expect(seen.reads.length, 'the read spy saw no read: it does not match the real path').toBe(
      names.length,
    );
    expect(seen.maxInFlight).toBeGreaterThan(1);
    expect(seen.maxInFlight).toBeLessThanOrEqual(SEARCH_COUNT_READ_CONCURRENCY);
  });

  it('gives the sequential answer, in the same order, with an unreadable file in the middle', async () => {
    const names = await seedMany(SEARCH_COUNT_READ_CONCURRENCY * 2 + 3);
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    // a file with matching lines (index ≡ 1, 2 or 3 mod 4), in the middle of the listing
    const unreadable = names.find((_, i) => i > names.length / 2 && i % 4 === 2) as string;
    const expected = await sequentialAnswer(vault, new Set([unreadable]));
    const { seen, restore } = watchReads(new Set([unreadable]));
    let counts: Map<string, number>;
    try {
      counts = await vault.searchCounts('needle', {});
    } finally {
      restore();
    }
    expect(expected.length).toBeGreaterThan(SEARCH_COUNT_READ_CONCURRENCY);
    expect([...counts.entries()]).toEqual(expected);
    // every text file read once, and nothing else: not the picture
    expect([...seen.reads].sort()).toEqual([...names].sort());
  });

  it('gives the sequential answer for named paths, a regex and a missing file', async () => {
    const names = await seedMany(SEARCH_COUNT_READ_CONCURRENCY + 5);
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    const named = [...names].reverse().concat(['f/missing.md', 'f/picture.png']);
    const expected = perFile(
      await vault.search('ne+dle', { regex: true, paths: named, limit: 2000 }),
    );
    const { seen, restore } = watchReads();
    let counts: Map<string, number>;
    try {
      counts = await vault.searchCounts('ne+dle', { regex: true, paths: named });
    } finally {
      restore();
    }
    // in the order the paths were named, as the one-at-a-time loop inserted them
    expect([...counts.keys()]).toEqual(named.filter((p) => expected.has(p)));
    expect(sorted(counts)).toEqual(sorted(expected));
    expect(seen.reads).not.toContain('f/picture.png');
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
