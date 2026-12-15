import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLIENT_SAFE_RESULT_CHARS,
  MAX_SEARCH_LINES_PER_FILE,
  MAX_SEARCH_RANK_STATS,
} from '../../src/storage/limits.ts';
import { rankedHint } from '../../src/tools/search-ranked.ts';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';
import { type Harness, startHarness, text } from './harness.ts';

// vault_search's `sort`: "relevance" (the default: most matching lines first, then the most
// recently modified, then the path), "recent" (most recently modified first, then the path) and
// "path" (the order before 0.11.0). Every case runs on both engines.

const engines: { name: string; ripgrepPath: string | null }[] = [
  { name: 'builtin (JS fallback)', ripgrepPath: null },
  ...(TEST_RIPGREP !== null ? [{ name: 'ripgrep (real binary)', ripgrepPath: TEST_RIPGREP }] : []),
];

interface Ranked {
  query: string;
  regex: boolean;
  files: { path: string; count?: number; matches: { line: number; text: string }[] }[];
  total: number;
  matchedFiles?: number;
  matchedLines?: number;
  truncated: boolean;
  hint?: string;
}

const lines = (word: string, n: number): string =>
  `${Array.from({ length: n }, (_, i) => `${word} line ${i + 1}`).join('\n')}\n`;

/** A fixed modification time, `minutes` after a base, so mtime order never rests on how fast
 *  the test wrote its files. */
const at = (minutes: number): Date => new Date(Date.UTC(2026, 0, 1, 0, minutes));

describe.each(engines)('vault_search sort ($name)', ({ ripgrepPath }) => {
  let h: Harness;

  beforeEach(async () => {
    h = await startHarness(undefined, ripgrepPath);
  });

  afterEach(async () => {
    await h.close();
  });

  /** Writes files straight to disk with the given times, then lets the index see them. */
  async function seed(files: { path: string; content: string; minutes?: number }[]) {
    for (const f of files) {
      const abs = path.join(h.root, ...f.path.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, f.content);
      if (f.minutes !== undefined) await fs.utimes(abs, at(f.minutes), at(f.minutes));
    }
    await h.runtime.index.reconcile(h.runtime.adapter);
  }

  const search = async (args: Record<string, unknown>): Promise<Ranked> => {
    const r = await h.call('vault_search', args);
    expect(r.isError, text(r)).toBeFalsy();
    return r.structuredContent as unknown as Ranked;
  };

  it('relevance puts the note with the most matching lines first', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 1), minutes: 3 },
      { path: 'b.md', content: lines('needle', 2), minutes: 2 },
      { path: 'z.md', content: lines('needle', 4), minutes: 1 },
    ]);
    const r = await search({ query: 'needle', sort: 'relevance' });
    expect(r.files.map((f) => [f.path, f.count])).toEqual([
      ['z.md', 4],
      ['b.md', 2],
      ['a.md', 1],
    ]);
  });

  it('ties go to the most recently modified, then to the path', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 2), minutes: 1 },
      { path: 'b.md', content: lines('needle', 2), minutes: 5 },
      { path: 'c.md', content: lines('needle', 2), minutes: 1 },
      { path: 'd.md', content: lines('needle', 3), minutes: 0 },
    ]);
    const r = await search({ query: 'needle' });
    expect(r.files.map((f) => f.path)).toEqual(['d.md', 'b.md', 'a.md', 'c.md']);
  });

  it('recent orders by modification time, a .canvas file by its stat', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 3), minutes: 1 },
      { path: 'b.md', content: lines('needle', 1), minutes: 4 },
      { path: 'c.canvas', content: '{"nodes":[{"text":"needle"}]}\n', minutes: 9 },
      { path: 'd.md', content: lines('needle', 1), minutes: 4 },
    ]);
    const adapter = h.runtime.adapter;
    const real = adapter.modifiedAt.bind(adapter);
    const statted: string[] = [];
    adapter.modifiedAt = async (p: string) => {
      statted.push(p);
      return await real(p);
    };
    try {
      const r = await search({ query: 'needle', sort: 'recent' });
      expect(r.files.map((f) => f.path)).toEqual(['c.canvas', 'b.md', 'd.md', 'a.md']);
      // a note's time comes from its index entry: only the canvas file was statted
      expect(statted).toEqual(['c.canvas']);
    } finally {
      adapter.modifiedAt = real;
    }
  });

  it(`stats at most ${MAX_SEARCH_RANK_STATS} files the index does not hold; the rest rank as the oldest`, async () => {
    const files = Array.from({ length: MAX_SEARCH_RANK_STATS + 1 }, (_, i) => ({
      path: `t/${String(i).padStart(3, '0')}.txt`,
      content: 'needle\n',
      minutes: 10,
    }));
    // the last in path order is the newest, but it is past the stat budget
    (files.at(-1) as { minutes: number }).minutes = 50;
    (files.at(-2) as { minutes: number }).minutes = 40;
    await seed(files);
    const adapter = h.runtime.adapter;
    const real = adapter.modifiedAt.bind(adapter);
    let stats = 0;
    adapter.modifiedAt = async (p: string) => {
      stats += 1;
      return await real(p);
    };
    try {
      const r = await search({ query: 'needle', sort: 'recent', limit: 50 });
      expect(stats).toBe(MAX_SEARCH_RANK_STATS);
      expect(r.files[0]?.path).toBe(files.at(-2)?.path);
      expect(r.files.map((f) => f.path)).not.toContain(files.at(-1)?.path);
      expect(r.matchedFiles).toBe(MAX_SEARCH_RANK_STATS + 1);
    } finally {
      adapter.modifiedAt = real;
    }
  });

  it('the default is relevance', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 1), minutes: 1 },
      { path: 'b.md', content: lines('needle', 3), minutes: 2 },
      { path: 'c.md', content: lines('needle', 1), minutes: 3 },
    ]);
    const byDefault = await search({ query: 'needle' });
    expect(byDefault).toEqual(await search({ query: 'needle', sort: 'relevance' }));
    expect(byDefault.files.map((f) => f.path)).toEqual(['b.md', 'c.md', 'a.md']);
  });

  it('sort "path" returns exactly what the previous release returned', async () => {
    await h.call('vault_write', {
      path: '00-inbox/todo.md',
      content: '---\ntype: task\nstatus: open\n---\nBuy milk\n',
    });
    await h.call('vault_write', { path: '02-areas/health.md', content: 'Drink milk\n' });
    await h.call('vault_write', { path: 'multi.md', content: 'milk one\nmilk two\n' });
    const r = await search({ query: 'milk', sort: 'path' });
    // the expectation the grouping test pinned before `sort` existed, field for field
    expect(r).toEqual({
      query: 'milk',
      regex: false,
      files: [
        { path: '00-inbox/todo.md', matches: [{ line: 5, text: 'Buy milk' }] },
        { path: '02-areas/health.md', matches: [{ line: 1, text: 'Drink milk' }] },
        {
          path: 'multi.md',
          matches: [
            { line: 1, text: 'milk one' },
            { line: 2, text: 'milk two' },
          ],
        },
      ],
      total: 4,
      truncated: false,
    });
    const limited = await search({ query: 'milk', sort: 'path', limit: 1 });
    // Which line survives a cut was never fixed with ripgrep: its parallel walk stops at `limit`
    // in the order it finds files, before the sort by path. That is the old behaviour, kept; the
    // builtin engine walks in path order, so there it is the first file by path.
    const kept =
      ripgrepPath === null
        ? [{ path: '00-inbox/todo.md', matches: [{ line: 5, text: 'Buy milk' }] }]
        : limited.files;
    expect(kept).toHaveLength(1);
    expect(limited).toEqual({
      query: 'milk',
      regex: false,
      files: kept,
      total: 1,
      truncated: true,
      hint: '1 matching lines are shown, your limit of 1; more may exist: raise limit (up to 50) or narrow with pathPrefix (a folder), tags, where or glob, or search for something more specific.',
    });
  });

  it('limit 3 over 13 matching notes returns the three best, not the first three', async () => {
    // 13 matching notes of one line each, except the last by path, which has six
    const files = Array.from({ length: 13 }, (_, i) => ({
      path: `notes/${String(i + 1).padStart(2, '0')}.md`,
      content: lines('needle', i === 12 ? 6 : 1),
      minutes: 1,
    }));
    // the newest three are spread over the path order; the six-line note is the oldest
    for (const [i, minutes] of [
      [4, 9],
      [8, 8],
      [1, 7],
      [12, 0],
    ] as const) {
      files[i] = { ...(files[i] as (typeof files)[number]), minutes };
    }
    await seed(files);

    // relevance: the note with six lines comes back (its first three), not notes/01..03
    const r = await search({ query: 'needle', limit: 3 });
    expect(r.files.map((f) => [f.path, f.count, f.matches.map((m) => m.line)])).toEqual([
      ['notes/13.md', 6, [1, 2, 3]],
    ]);
    expect(r).toMatchObject({ total: 3, matchedFiles: 13, matchedLines: 18, truncated: true });

    // recent: the three most recently modified notes, not the three first by path
    const recent = await search({ query: 'needle', sort: 'recent', limit: 3 });
    expect(recent.files.map((f) => f.path)).toEqual(['notes/05.md', 'notes/09.md', 'notes/02.md']);

    // path: what the previous release returned — on the builtin engine the first three by path;
    // ripgrep's parallel walk cuts in the order it finds files (see the test above)
    const byPath = await search({ query: 'needle', sort: 'path', limit: 3 });
    // three lines, but not always three files with ripgrep: found first, notes/13.md gives all three
    expect(byPath.total).toBe(3);
    if (ripgrepPath === null) {
      expect(byPath.files.map((f) => f.path)).toEqual([
        'notes/01.md',
        'notes/02.md',
        'notes/03.md',
      ]);
    }
  });

  it('count, matchedFiles and matchedLines are right, and total is the number of lines returned', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 7), minutes: 1 },
      { path: 'b.md', content: `${lines('needle', 2)}plain\n`, minutes: 2 },
      { path: 'c.txt', content: 'needle needle needle\n', minutes: 3 },
      { path: 'd.md', content: 'nothing here\n', minutes: 4 },
    ]);
    const r = await search({ query: 'needle' });
    expect(r.files.map((f) => [f.path, f.count, f.matches.length])).toEqual([
      ['a.md', 7, 5],
      ['b.md', 2, 2],
      ['c.txt', 1, 1],
    ]);
    expect(r.matchedFiles).toBe(3);
    expect(r.matchedLines).toBe(10);
    expect(r.total).toBe(8);
    expect(r.total).toBe(r.files.reduce((sum, f) => sum + f.matches.length, 0));
    expect(r.truncated).toBe(true);
    expect(r.hint).toBe(rankedHint(8, 10, 3, 'relevance', 'perFile', 50));
  });

  it('a file contributes at most five lines', async () => {
    await seed([{ path: 'many.md', content: lines('needle', 12), minutes: 1 }]);
    const r = await search({ query: 'needle', sort: 'recent' });
    expect(r.files).toHaveLength(1);
    expect(r.files[0]?.count).toBe(12);
    expect(r.files[0]?.matches.map((m) => m.line)).toEqual([1, 2, 3, 4, 5]);
    expect(MAX_SEARCH_LINES_PER_FILE).toBe(5);
    expect(r).toMatchObject({ total: 5, matchedFiles: 1, matchedLines: 12, truncated: true });
    expect(r.hint).toContain('at most 5 lines per note');
  });

  it('an uncut ranked search carries no hint and truncated false', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 2), minutes: 1 },
      { path: 'b.md', content: lines('needle', 1), minutes: 2 },
    ]);
    const r = await search({ query: 'needle' });
    expect(r).toMatchObject({ total: 3, matchedFiles: 2, matchedLines: 3, truncated: false });
    expect(r.hint).toBeUndefined();
  });

  it('zero hits: the counts are zero and the hint is the zero-hit hint', async () => {
    await seed([{ path: 'a.md', content: 'plain\n' }]);
    const r = await search({ query: 'absent-word' });
    expect(r).toMatchObject({ files: [], total: 0, matchedFiles: 0, matchedLines: 0 });
    expect(r.truncated).toBe(false);
    expect(r.hint).toContain('spelling');
  });

  it('where and tags narrow before ranking', async () => {
    await seed([
      { path: 'a.md', content: `---\nstatus: open\ntags: [x]\n---\n${lines('needle', 1)}` },
      { path: 'b.md', content: `---\nstatus: open\ntags: [x]\n---\n${lines('needle', 2)}` },
      // the most matching lines, but outside the filter
      { path: 'c.md', content: `---\nstatus: done\ntags: [y]\n---\n${lines('needle', 9)}` },
      { path: 'd.txt', content: lines('needle', 9) },
    ]);
    const byWhere = await search({
      query: 'needle',
      where: [{ field: 'status', op: 'eq', value: 'open' }],
    });
    expect(byWhere.files.map((f) => f.path)).toEqual(['b.md', 'a.md']);
    expect(byWhere).toMatchObject({ matchedFiles: 2, matchedLines: 3 });
    const byTags = await search({ query: 'needle', tags: { any: ['x'] } });
    expect(byTags.files.map((f) => f.path)).toEqual(['b.md', 'a.md']);
    const byGlob = await search({ query: 'needle', glob: '[ab].md' });
    expect(byGlob.files.map((f) => f.path)).toEqual(['b.md', 'a.md']);
    const none = await search({ query: 'needle', tags: { any: ['absent'] } });
    expect(none).toMatchObject({ total: 0, matchedFiles: 0, matchedLines: 0 });
    expect(none.hint).toContain('filter');
  });

  it('201 to 500 candidates are counted in chunks and ranked as one list', async () => {
    const files = Array.from({ length: 260 }, (_, i) => ({
      path: `c/${String(i).padStart(3, '0')}.md`,
      content: `---\ntags: [x]\n---\n${lines('needle', 1)}`,
      minutes: 1,
    }));
    // the best sits in the second chunk
    files[250] = {
      ...(files[250] as (typeof files)[number]),
      content: `---\ntags: [x]\n---\n${lines('needle', 3)}`,
    };
    await seed(files);
    const r = await search({ query: 'needle', tags: { any: ['x'] }, limit: 5 });
    expect(r.files[0]?.path).toBe('c/250.md');
    expect(r).toMatchObject({ matchedFiles: 260, matchedLines: 262, truncated: true });
  }, 60_000);

  it('more than 500 candidates still rank correctly', async () => {
    const files = Array.from({ length: 520 }, (_, i) => ({
      path: `big/${String(i).padStart(4, '0')}.md`,
      content: `---\ntags: [y]\n---\n${lines('needle', 1)}`,
      minutes: 1,
    }));
    files[517] = {
      ...(files[517] as (typeof files)[number]),
      content: `---\ntags: [y]\n---\n${lines('needle', 4)}`,
    };
    // outside the filter, with more lines than any candidate
    files.push({
      path: 'other/many.md',
      content: `---\ntags: [z]\n---\n${lines('needle', 20)}`,
      minutes: 2,
    });
    files.push({ path: 'other/plain.txt', content: lines('needle', 20), minutes: 2 });
    await seed(files);
    const r = await search({ query: 'needle', tags: { any: ['y'] }, limit: 10 });
    expect(r.files[0]?.path).toBe('big/0517.md');
    expect(r.files.every((f) => f.path.startsWith('big/'))).toBe(true);
    expect(r).toMatchObject({ matchedFiles: 520, matchedLines: 523, truncated: true });
  }, 60_000);

  it('a file that gains matching lines between the passes returns at most its counted lines', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 1), minutes: 1 },
      { path: 'b.md', content: lines('needle', 2), minutes: 2 },
    ]);
    const adapter = h.runtime.adapter;
    const real = adapter.searchCounts.bind(adapter);
    adapter.searchCounts = async (...args: Parameters<typeof real>) => {
      const counts = await real(...args);
      // counted with one line; by the line pass it has four
      await fs.writeFile(path.join(h.root, 'a.md'), lines('needle', 4));
      return counts;
    };
    try {
      const r = await search({ query: 'needle' });
      expect(r.files.map((f) => [f.path, f.count, f.matches.map((m) => m.line)])).toEqual([
        ['b.md', 2, [1, 2]],
        ['a.md', 1, [1]],
      ]);
      expect(r).toMatchObject({ total: 3, matchedFiles: 2, matchedLines: 3, truncated: false });
      expect(r.total).toBeLessThanOrEqual(r.matchedLines as number);
      expect(r.hint).toBeUndefined();
    } finally {
      adapter.searchCounts = real;
    }
  });

  it('a file deleted between the passes is left out', async () => {
    await seed([
      { path: 'a.md', content: lines('needle', 3), minutes: 1 },
      { path: 'b.md', content: lines('needle', 1), minutes: 2 },
    ]);
    const adapter = h.runtime.adapter;
    const real = adapter.searchCounts.bind(adapter);
    adapter.searchCounts = async (...args: Parameters<typeof real>) => {
      const counts = await real(...args);
      await fs.rm(path.join(h.root, 'a.md'));
      return counts;
    };
    try {
      const r = await search({ query: 'needle' });
      expect(r.files.map((f) => f.path)).toEqual(['b.md']);
      expect(r.total).toBe(1);
      expect(r.matchedLines).toBe(4);
      expect(r.truncated).toBe(true);
      expect(r.hint).toBe(rankedHint(1, 4, 2, 'relevance', 'changed', 50));
    } finally {
      adapter.searchCounts = real;
    }
  });

  it('a match inside _brainstem/ or a dot folder changes neither the counts nor the totals', async () => {
    await seed([{ path: 'ok.md', content: lines('needle', 2), minutes: 1 }]);
    const before = await search({ query: 'needle' });
    await fs.mkdir(path.join(h.root, '_brainstem', 'tx'), { recursive: true });
    await fs.writeFile(path.join(h.root, '_brainstem', 'tx', 'leak.md'), lines('needle', 9));
    await fs.mkdir(path.join(h.root, '.obsidian'), { recursive: true });
    await fs.writeFile(path.join(h.root, '.obsidian', 'app.json'), lines('needle', 9));
    await fs.mkdir(path.join(h.root, 'notes', '.hidden'), { recursive: true });
    await fs.writeFile(path.join(h.root, 'notes', '.hidden', 'x.md'), lines('needle', 9));
    for (const sort of ['relevance', 'recent']) {
      const after = await search({ query: 'needle', sort });
      expect(after.files.map((f) => [f.path, f.count])).toEqual([['ok.md', 2]]);
      expect(after).toMatchObject({ matchedFiles: 1, matchedLines: 2, total: 2 });
    }
    expect(await search({ query: 'needle' })).toEqual(before);
  });

  it('a ranked result cut by the character budget says so and stays within it', async () => {
    const folder = ['s', 't', 'u', 'v', 'w'].map((c) => c.repeat(120)).join('/');
    await seed(
      Array.from({ length: 50 }, (_, i) => ({
        path: `${folder}/hit-${String(i).padStart(2, '0')}.md`,
        content: `${'findme word '.repeat(100)}\n`,
        minutes: i,
      })),
    );
    const r = await search({ query: 'findme', limit: 50 });
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(CLIENT_SAFE_RESULT_CHARS);
    expect(r.truncated).toBe(true);
    expect(r.total).toBeGreaterThan(0);
    expect(r.total).toBeLessThan(50);
    expect(r.matchedFiles).toBe(50);
    expect(r.hint).toContain('did not fit');
    expect(r.hint).not.toContain('raise limit');
    // the newest come first (one line each: ties go to the most recently modified)
    expect(r.files[0]?.path).toBe(`${folder}/hit-49.md`);
  });
});

describe('vault_search sort: the input schema', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await startHarness();
    await h.call('vault_write', { path: 'a.md', content: 'needle\n' });
  });
  afterEach(async () => {
    await h.close();
  });

  it('accepts the three values and refuses another', async () => {
    for (const sort of ['relevance', 'recent', 'path']) {
      const r = await h.call('vault_search', { query: 'needle', sort });
      expect(r.isError, `${sort}: ${text(r)}`).toBeFalsy();
    }
    const bad = await h.call('vault_search', { query: 'needle', sort: 'alphabetical' });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain('sort');
  });

  it('the description says how results are ordered and names sort', async () => {
    const { tools } = await h.client.listTools();
    const tool = tools.find((t) => t.name === 'vault_search');
    expect(tool?.description).toContain('sort');
    expect(tool?.description).toMatch(/most matching lines first/);
  });
});

describe('rankedHint', () => {
  it('a cut by the limit names what was shown and how it was ranked, in the present style', () => {
    expect(rankedHint(50, 1240, 310, 'relevance', 'limit', 50)).toBe(
      '50 of 1,240 matching lines in 310 notes shown, the notes with the most matching lines first: narrow with pathPrefix, tags, where or glob, or search for something more specific.',
    );
    expect(rankedHint(10, 1240, 310, 'recent', 'limit', 10)).toBe(
      '10 of 1,240 matching lines in 310 notes shown, the most recently modified notes first: raise limit (up to 50), narrow with pathPrefix, tags, where or glob, or search for something more specific.',
    );
  });

  it('a cut by the result size: a higher limit does not help', () => {
    const hint = rankedHint(20, 400, 80, 'relevance', 'budget', 50);
    expect(hint).toContain('did not fit the result size');
    expect(hint).toContain('A higher limit does not help.');
    expect(hint).not.toContain('raise limit');
  });

  it('lines that went away between the two passes: search again', () => {
    expect(rankedHint(1, 4, 2, 'relevance', 'changed', 50)).toContain('changed while');
  });

  it('a cut only by the lines per note: read the note for the rest', () => {
    const hint = rankedHint(5, 12, 1, 'relevance', 'perFile', 50);
    expect(hint).toContain('5 of 12 matching lines in 1 note shown');
    expect(hint).toContain('at most 5 lines per note');
    expect(hint).not.toContain('raise limit');
  });
});
