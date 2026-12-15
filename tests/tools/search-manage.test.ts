import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLIENT_SAFE_RESULT_CHARS, MAX_SEARCH_RESULTS } from '../../src/storage/limits.ts';
import { truncatedHint } from '../../src/tools/search.ts';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';
import { flatHits, type Harness, startHarness, text } from './harness.ts';

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Polls until `cond()` holds (or the deadline passes — the caller's assertion then reports the
 *  actual state). For "the call has reached X" checks, which a fixed sleep under-waits on a
 *  loaded CI runner: the in-flight tool call crosses a real HTTP round-trip plus planning I/O
 *  before it can hit the instrumented adapter method. */
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

let h: Harness;

beforeEach(async () => {
  h = await startHarness();
  await h.call('vault_write', {
    path: '00-inbox/todo.md',
    content: '---\ntype: task\nstatus: open\n---\nBuy milk\n',
  });
  await h.call('vault_write', {
    path: '01-projects/brainstem/plan.md',
    content: '---\ntype: project\nstatus: open\n---\nShip it\n',
  });
  await h.call('vault_write', { path: '02-areas/health.md', content: 'Drink milk\n' });
});

afterEach(async () => {
  await h.close();
});

describe('vault_search', () => {
  it('returns literal matches with a truncation flag and honors limit/prefix', async () => {
    const r = await h.call('vault_search', { query: 'milk' });
    expect(r.structuredContent).toMatchObject({ query: 'milk', truncated: false });
    const matches = flatHits(r);
    // one line each: ranked by modification time, which two quick writes may share
    expect(matches.map((m) => m.path).sort()).toEqual(['00-inbox/todo.md', '02-areas/health.md']);
    const limited = await h.call('vault_search', { query: 'milk', limit: 1 });
    expect(limited.structuredContent).toMatchObject({ truncated: true });
    const scoped = await h.call('vault_search', { query: 'milk', pathPrefix: '02-areas' });
    expect(flatHits(scoped)).toHaveLength(1);
    const empty = await h.call('vault_search', { query: '  ' });
    expect(empty.isError).toBe(true);
  });

  it('adds the zero-hit hint only on zero hits, and only advice that is true for the call', async () => {
    const zero = await h.call('vault_search', { query: 'nonexistentword' });
    expect((zero.structuredContent as { total: number }).total).toBe(0);
    expect((zero.structuredContent as { hint?: string }).hint).toContain('spelling');
    // regex needs ripgrep, which a given install may lack: never send a caller into UNSUPPORTED
    expect((zero.structuredContent as { hint?: string }).hint).not.toContain('regex');

    const some = await h.call('vault_search', { query: 'milk' });
    expect((some.structuredContent as { hint?: string }).hint).toBeUndefined();
  });

  it('a truncated search with hits carries a hint saying what was cut and how to narrow; an uncut one carries none', async () => {
    type Sc = { total: number; truncated: boolean; hint?: string };
    // cut by limit
    const limited = (await h.call('vault_search', { query: 'milk', limit: 1 })).structuredContent;
    expect(limited).toMatchObject({ total: 1, truncated: true });
    const limitHint = (limited as Sc).hint ?? '';
    expect(limitHint.length).toBeGreaterThan(0);
    expect(limitHint).toContain('pathPrefix');
    expect(limitHint).toContain('raise limit'); // the caller's own small limit: raising it helps
    // cut by the result budget: the adapter answers fifty hits too big to send together (a real
    // vault needs paths past what Windows allows to get there, so the answer is injected). The
    // injected answer replaces the one pass a path-ordered search makes; the ranked budget cut is
    // covered in search-sort.test.ts.
    const adapter = h.runtime.adapter;
    const real = adapter.search.bind(adapter);
    adapter.search = async () =>
      Array.from({ length: 50 }, (_, i) => ({
        path: `${'deep-folder-name/'.repeat(50)}note-${i}.md`,
        line: 1,
        text: 'budgetcut '.repeat(40),
      }));
    try {
      const cut = (await h.call('vault_search', { query: 'budgetcut', limit: 50, sort: 'path' }))
        .structuredContent as Sc;
      expect(cut.truncated).toBe(true);
      expect(cut.total).toBeGreaterThan(0);
      expect(cut.total).toBeLessThan(50);
      expect((cut.hint ?? '').length).toBeGreaterThan(0);
      expect(cut.hint).toContain('did not fit');
      expect(cut.hint).not.toContain('raise limit'); // raising limit does not help against the budget
      expect(cut.hint).toContain('pathPrefix');
      expect(JSON.stringify(cut).length).toBeLessThanOrEqual(CLIENT_SAFE_RESULT_CHARS);
    } finally {
      adapter.search = real;
    }
    // not cut: no hint
    const whole = (await h.call('vault_search', { query: 'milk' })).structuredContent as Sc;
    expect(whole).toMatchObject({ truncated: false });
    expect(whole.hint).toBeUndefined();
  });

  it('reports total and truncated alongside the matches', async () => {
    const r = await h.call('vault_search', { query: 'milk' });
    expect(r.structuredContent).toMatchObject({ total: 2, truncated: false });
    const limited = await h.call('vault_search', { query: 'milk', limit: 1 });
    expect(limited.structuredContent).toMatchObject({ total: 1, truncated: true });
  });

  it('returns each hit once: grouped per file under "files", with no flat "matches" list', async () => {
    await h.call('vault_write', { path: 'multi.md', content: 'milk one\nmilk two\n' });
    const r = await h.call('vault_search', { query: 'milk' });
    const sc = r.structuredContent as {
      files: { path: string; matches: { line: number; text: string }[] }[];
    };
    expect('matches' in sc).toBe(false);
    const multi = sc.files.find((f) => f.path === 'multi.md');
    expect(multi?.matches.map((m) => m.line)).toEqual([1, 2]);
    expect(multi?.matches.map((m) => m.text)).toEqual(['milk one', 'milk two']);
    // the file with the most matching lines first; the one-line files after it in either order
    // (ranked by modification time, which two quick writes may share)
    expect(sc.files[0]?.path).toBe('multi.md');
    expect(sc.files.map((f) => f.path).sort()).toEqual([
      '00-inbox/todo.md',
      '02-areas/health.md',
      'multi.md',
    ]);
    const tools = (await h.client.listTools()).tools;
    const schema = tools.find((t) => t.name === 'vault_search')?.outputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).not.toContain('matches');
  });

  it('keeps all fifty long hits in long paths within the client-safe size', async () => {
    const folder = 'deeply-nested-folder-name/'.repeat(5);
    await fs.mkdir(path.join(h.root, folder), { recursive: true });
    for (let i = 0; i < 50; i++) {
      await fs.writeFile(
        path.join(h.root, folder, `a-fairly-long-note-name-${i}.md`),
        `${'x'.repeat(190)} budgetword ${'y'.repeat(190)}\n`,
      );
    }
    await h.runtime.index.reconcile(h.runtime.adapter);
    const r = await h.call('vault_search', { query: 'budgetword', limit: 50 });
    const sc = r.structuredContent as { total: number; truncated: boolean };
    expect(sc.total).toBe(50);
    expect(flatHits(r)).toHaveLength(50);
    expect(JSON.stringify(r.structuredContent).length).toBeLessThanOrEqual(
      CLIENT_SAFE_RESULT_CHARS,
    );
  });

  it('narrows candidates by tags before searching text', async () => {
    await h.call('vault_write', {
      path: '03-tagged/a.md',
      content: '---\ntags: [proj]\n---\nmilk in the fridge\n',
    });
    await h.call('vault_write', {
      path: '03-tagged/b.md',
      content: '---\ntags: [other]\n---\nmilk on the shelf\n',
    });
    const r = await h.call('vault_search', { query: 'milk', tags: { any: ['proj'] } });
    const hits = flatHits(r);
    expect(hits.map((m) => m.path)).toEqual(['03-tagged/a.md']);
  });

  it('narrows candidates by a where condition before searching text', async () => {
    const r = await h.call('vault_search', {
      query: 'milk',
      where: [{ field: 'status', op: 'eq', value: 'open' }],
    });
    // '00-inbox/todo.md' has status:open and contains "milk"; '02-areas/health.md' has no
    // frontmatter at all, so the where condition excludes it even though it also matches "milk".
    const hits = flatHits(r);
    expect(hits.map((m) => m.path)).toEqual(['00-inbox/todo.md']);
  });

  it('narrows candidates by a where "contains" array value (any of) before searching text', async () => {
    // Same compiler as vault_query: an array value on "contains" matches any of its needles.
    const r = await h.call('vault_search', {
      query: 'milk',
      where: [{ field: 'status', op: 'contains', value: ['zzz', 'ope'] }],
    });
    const hits = flatHits(r);
    expect(hits.map((m) => m.path)).toEqual(['00-inbox/todo.md']);
  });

  it('narrows candidates by glob before searching text', async () => {
    await h.call('vault_write', { path: 'note.txt', content: 'milk in a plain text file\n' });
    const r = await h.call('vault_search', { query: 'milk', glob: '**/*.md' });
    const hits = flatHits(r);
    expect(hits.map((m) => m.path)).not.toContain('note.txt');
    expect(flatHits(r).map((m) => m.path)).toContain('00-inbox/todo.md');
  });

  it('regex:true without ripgrep now runs through the builtin engine (this harness runs the JS fallback)', async () => {
    const r = await h.call('vault_search', { query: 'mi.k', regex: true });
    expect(r.isError).toBeFalsy();
    const hits = flatHits(r);
    expect(hits.map((m) => m.path)).toContain('00-inbox/todo.md');
  });

  // Regression: candidate filtering used to run one unscoped, alphabetically-ordered
  // adapter.search() call and filter its (limit-capped) output by candidate path afterwards —
  // so if enough non-candidate files sorted before any candidate file, the limit was exhausted
  // before a single candidate was ever scanned, silently returning zero results with
  // truncated:false. Both branches below (chunked ≤MAX_QUERY_ROWS candidates, and the
  // full-scan fallback when the candidate list itself is truncated) must never do that.
  describe('candidate filtering never drops real matches', () => {
    async function writeTagged(paths: string[], tag: string): Promise<void> {
      for (let i = 0; i < paths.length; i += 50) {
        const batch = paths.slice(i, i + 50);
        await Promise.all(
          batch.map(async (p) => {
            await h.runtime.adapter.write(p, `---\ntags: [${tag}]\n---\nneedle here\n`);
            await h.runtime.index.refreshPath(h.runtime.adapter, p);
          }),
        );
      }
    }

    it('chunks a 201..500-candidate search instead of exhausting the limit on non-candidate files first', async () => {
      const untagged = Array.from(
        { length: 60 },
        (_, i) => `a-untagged-${String(i).padStart(3, '0')}.md`,
      );
      const tagged = Array.from(
        { length: 201 },
        (_, i) => `z-tagged-${String(i).padStart(3, '0')}.md`,
      );
      await writeTagged(untagged, 'other');
      await writeTagged(tagged, 'x');

      const r = await h.call('vault_search', { query: 'needle', tags: { any: ['x'] } });
      const hits = flatHits(r);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((m) => m.path.startsWith('z-tagged-'))).toBe(true);
      expect((r.structuredContent as { truncated: boolean }).truncated).toBe(true);
    }, 30_000);

    it('still finds matches via the full-scan fallback when the candidate set exceeds MAX_QUERY_ROWS', async () => {
      const tagged = Array.from({ length: 520 }, (_, i) => `big-${String(i).padStart(4, '0')}.md`);
      await writeTagged(tagged, 'y');

      const r = await h.call('vault_search', { query: 'needle', tags: { any: ['y'] } });
      const hits = flatHits(r);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((m) => m.path.startsWith('big-'))).toBe(true);
      expect((r.structuredContent as { truncated: boolean }).truncated).toBe(true);
    }, 30_000);
  });
});

// Regex-result parity end-to-end: 'builtin' (ripgrepPath: null, always runs — see
// src/vault/safe-regex.ts's compileSafeSearch) and, only when a real binary is on PATH,
// 'ripgrep' — the same query through the same tool must find the same note either way.
const regexToolBackends: { name: string; ripgrepPath: string | null }[] = [
  { name: 'builtin (JS fallback)', ripgrepPath: null },
  ...(TEST_RIPGREP !== null ? [{ name: 'ripgrep (real binary)', ripgrepPath: TEST_RIPGREP }] : []),
];

describe.each(regexToolBackends)('vault_search regex ($name)', ({ ripgrepPath }) => {
  it('runs a regex query end-to-end through the tool', async () => {
    const regexHarness = await startHarness(undefined, ripgrepPath);
    try {
      await regexHarness.call('vault_write', { path: 'r.md', content: 'a cat and a dog\n' });
      const r = await regexHarness.call('vault_search', { query: 'cat|dog', regex: true });
      expect(r.structuredContent).toMatchObject({ regex: true, truncated: false });
      const hits = flatHits(r);
      expect(hits.map((m) => m.path)).toEqual(['r.md']);
    } finally {
      await regexHarness.close();
    }
  });

  it('returns the line as it is, trailing whitespace included, whichever engine ran', async () => {
    // an agent hands this text back to vault_edit as the exact string to replace: the two
    // engines must return the same bytes (the JS one used to trim the end)
    const regexHarness = await startHarness(undefined, ripgrepPath);
    try {
      await regexHarness.call('vault_write', { path: 'w.md', content: 'keep me   \nplain\n' });
      const r = await regexHarness.call('vault_search', { query: 'keep', regex: true });
      expect(flatHits(r)[0]?.text).toBe('keep me   ');
    } finally {
      await regexHarness.close();
    }
  });
});

describe('vault_search regex — INVALID_INPUT when ripgrep is absent', () => {
  it('a construct outside the reduced syntax fails, naming why', async () => {
    const builtinHarness = await startHarness(undefined, null);
    try {
      const r = await builtinHarness.call('vault_search', { query: '^abc', regex: true });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('found no usable ripgrep at startup');
    } finally {
      await builtinHarness.close();
    }
  });
});

describe('vault_search_frontmatter', () => {
  it('queries the index by equals/contains/exists and requires a criterion', async () => {
    const r = await h.call('vault_search_frontmatter', { field: 'status', equals: 'open' });
    expect(r.structuredContent).toMatchObject({ truncated: false });
    expect((r.structuredContent as { hits: { path: string }[] }).hits.map((x) => x.path)).toEqual([
      '00-inbox/todo.md',
      '01-projects/brainstem/plan.md',
    ]);
    const ex = await h.call('vault_search_frontmatter', { field: 'type', exists: false });
    expect((ex.structuredContent as { hits: { path: string }[] }).hits.map((x) => x.path)).toEqual([
      '02-areas/health.md',
    ]);
    const none = await h.call('vault_search_frontmatter', { field: 'type' });
    expect(none.isError).toBe(true);
    expect(text(none)).toMatch(/INVALID_INPUT/);
  });

  it('caps hits at MAX_FRONTMATTER_HITS and sets truncated', async () => {
    for (let i = 0; i < 505; i += 1) {
      h.runtime.index.upsert({
        path: `bulk/n${i}.md`,
        frontmatter: { status: 'open' },
        hasFrontmatter: true,
        size: 1,
        modifiedAt: new Date().toISOString(),
        hash: `hash-${i}`,
        links: [],
        tags: [],
        headings: [],
        blockIds: [],
        wordCount: 0,
      });
    }
    const r = await h.call('vault_search_frontmatter', { field: 'status', equals: 'open' });
    const sc = r.structuredContent as { hits: unknown[]; truncated: boolean };
    expect(sc.hits).toHaveLength(500);
    expect((r.structuredContent as { truncated: boolean }).truncated).toBe(true);
  });
});

describe('vault_list', () => {
  it('description points at vault_query countOnly for counting/sizing a folder', async () => {
    const { tools } = await h.client.listTools();
    const tool = tools.find((t) => t.name === 'vault_list');
    expect(tool?.description).toMatch(/vault_query.*countOnly/);
  });

  it('lists with depth and glob and rejects hidden folders', async () => {
    const top = await h.call('vault_list', {});
    expect(top.structuredContent).toMatchObject({ truncated: false });
    expect(
      (top.structuredContent as { entries: { path: string; kind: string }[] }).entries.map(
        (e) => e.path,
      ),
    ).toEqual(['00-inbox', '01-projects', '02-areas']);
    const md = await h.call('vault_list', {
      path: '01-projects',
      depth: 3,
      glob: '**/*.md',
      includeDirs: false,
    });
    expect(
      (md.structuredContent as { entries: { path: string }[] }).entries.map((e) => e.path),
    ).toEqual(['01-projects/brainstem/plan.md']);
    const hidden = await h.call('vault_list', { path: '.obsidian' });
    expect(text(hidden)).toMatch(/INVALID_PATH/);
  });

  it('caps entries by count and by characters, and says how many there were', async () => {
    // Plain .txt files written in parallel batches: they are ignored by the frontmatter index,
    // so this exercises the list cap without a 2005-event watcher/index storm (slow on CI).
    const dir = path.join(h.root, 'bulk');
    await fs.mkdir(dir, { recursive: true });
    const names = Array.from({ length: 2005 }, (_, i) => `n${i}.txt`);
    for (let i = 0; i < names.length; i += 250) {
      await Promise.all(names.slice(i, i + 250).map((n) => fs.writeFile(path.join(dir, n), 'x')));
    }
    const r = await h.call('vault_list', { path: 'bulk', depth: 1 });
    const sc = r.structuredContent as { entries: unknown[]; truncated: boolean; hint?: string };
    // two caps: never more than MAX_LIST_ENTRIES, and never more characters than a client accepts
    expect(sc.entries.length).toBeGreaterThan(100);
    expect(sc.entries.length).toBeLessThanOrEqual(2000);
    expect(JSON.stringify(sc).length).toBeLessThanOrEqual(48_000);
    expect((r.structuredContent as { truncated: boolean }).truncated).toBe(true);
    expect(sc.hint).toContain('of 2005 entries');
  }, 60_000);
});

describe('vault_move / vault_delete', () => {
  it('moves files and folders keeping the index in sync', async () => {
    const mv = await h.call('vault_move', { from: '00-inbox/todo.md', to: '04-archive/todo.md' });
    expect(mv.structuredContent).toEqual({
      from: '00-inbox/todo.md',
      to: '04-archive/todo.md',
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      linksUpdated: [],
      failed: [],
    });
    expect(h.runtime.index.get('00-inbox/todo.md')).toBeUndefined();
    expect(h.runtime.index.get('04-archive/todo.md')?.frontmatter).toMatchObject({ type: 'task' });
    await h.call('vault_move', { from: '01-projects/brainstem', to: '01-projects/bs' });
    expect(h.runtime.index.get('01-projects/bs/plan.md')).toBeDefined();
    expect(h.runtime.index.get('01-projects/brainstem/plan.md')).toBeUndefined();
    const clash = await h.call('vault_move', {
      from: '04-archive/todo.md',
      to: '02-areas/health.md',
    });
    expect(text(clash)).toMatch(/ALREADY_EXISTS/);
  });

  it('drops deleted attachments from the index, alone and under a deleted folder', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
    await h.call('vault_write_binary', { path: 'att/img.png', base64: png, mimeType: 'image/png' });
    await h.call('vault_write_binary', {
      path: 'more/deep/img2.png',
      base64: png,
      mimeType: 'image/png',
    });
    // The folder watcher registers new assets asynchronously; do it deterministically here.
    h.runtime.index.addAsset('att/img.png');
    h.runtime.index.addAsset('more/deep/img2.png');
    await h.call('vault_write', { path: 'uses.md', content: '![[att/img.png]]\n' });
    expect(h.runtime.graph.resolve('att/img.png', 'uses.md').status).toBe('resolved');

    const one = await h.call('vault_delete', { path: 'att/img.png', confirm: true });
    expect(one.isError, text(one)).toBeFalsy();
    expect([...h.runtime.index.assets()]).not.toContain('att/img.png');
    expect(h.runtime.graph.resolve('att/img.png', 'uses.md').status).toBe('unresolved');

    const folder = await h.call('vault_delete', { path: 'more', confirm: true });
    expect(folder.isError, text(folder)).toBeFalsy();
    expect([...h.runtime.index.assets()]).not.toContain('more/deep/img2.png');
  });

  it('requires confirm=true and soft-deletes into .trash', async () => {
    const refused = await h.call('vault_delete', { path: '02-areas/health.md', confirm: false });
    expect(text(refused)).toMatch(/CONFIRM_REQUIRED/);
    const ok = await h.call('vault_delete', { path: '02-areas/health.md', confirm: true });
    expect(ok.structuredContent).toEqual({ path: '02-areas/health.md', trashed: true });
    expect(await fs.readFile(path.join(h.root, '.trash/02-areas/health.md'), 'utf8')).toBe(
      'Drink milk\n',
    );
    expect(h.runtime.index.get('02-areas/health.md')).toBeUndefined();
    const gone = await h.call('vault_read', { path: '02-areas/health.md' });
    expect(text(gone)).toMatch(/NOT_FOUND/);
  });

  it('locks every path already inside a folder being moved, so a concurrent write to an existing file in it cannot race the rename', async () => {
    await h.call('vault_write', { path: 'projF/plan.md', content: 'original\n' });
    await h.call('vault_write', { path: 'projF/notes.md', content: 'notes\n' });

    const events: string[] = [];
    const gate = deferred<void>();
    const originalMove = h.runtime.adapter.move.bind(h.runtime.adapter);
    h.runtime.adapter.move = (async (...args: Parameters<typeof originalMove>) => {
      events.push('move-start');
      await gate.promise;
      const result = await originalMove(...args);
      events.push('move-end');
      return result;
    }) as typeof originalMove;

    const movePromise = h.call('vault_move', { from: 'projF', to: 'projF2' });
    await waitFor(() => events.length > 0);
    expect(events).toEqual(['move-start']); // move is holding the lock, waiting on `gate`

    const writePromise = h.call('vault_write', { path: 'projF/plan.md', content: 'concurrent\n' });
    await new Promise((r) => setTimeout(r, 30));
    // Must still be blocked: with the fix, vault_write shares the 'projF/plan.md' lock key with
    // the folder move (before the fix, this key was disjoint from the move's [src, dst] lock and
    // the write would have run immediately here).
    expect(events).toEqual(['move-start']);

    gate.resolve();
    const [moveResult, writeResult] = await Promise.all([movePromise, writePromise]);
    expect(events).toEqual(['move-start', 'move-end']);
    expect(moveResult.isError).toBeFalsy();
    expect(writeResult.isError).toBeFalsy();

    // Fully serialized (the move ran to completion before the write, per the event order above):
    // the original note ends up only at the destination, and the write created an independent
    // new file at the now-vacated source path — the original content is never present twice.
    expect(text(await h.call('vault_read', { path: 'projF2/plan.md' }))).toBe('original\n');
    expect(text(await h.call('vault_read', { path: 'projF/plan.md' }))).toBe('concurrent\n');
    expect(text(await h.call('vault_read', { path: 'projF2/notes.md' }))).toBe('notes\n');
  });

  it('locks every path already inside a folder being deleted, so a concurrent write cannot race the soft-delete', async () => {
    await h.call('vault_write', { path: 'projG/plan.md', content: 'original\n' });

    const events: string[] = [];
    const gate = deferred<void>();
    const originalSoftDelete = h.runtime.adapter.softDelete.bind(h.runtime.adapter);
    h.runtime.adapter.softDelete = (async (...args: Parameters<typeof originalSoftDelete>) => {
      events.push('delete-start');
      await gate.promise;
      const result = await originalSoftDelete(...args);
      events.push('delete-end');
      return result;
    }) as typeof originalSoftDelete;

    const deletePromise = h.call('vault_delete', { path: 'projG', confirm: true });
    await waitFor(() => events.length > 0);
    expect(events).toEqual(['delete-start']);

    const writePromise = h.call('vault_write', { path: 'projG/plan.md', content: 'concurrent\n' });
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toEqual(['delete-start']);

    gate.resolve();
    const [deleteResult, writeResult] = await Promise.all([deletePromise, writePromise]);
    expect(events).toEqual(['delete-start', 'delete-end']);
    expect(deleteResult.isError).toBeFalsy();
    expect(writeResult.isError).toBeFalsy();

    expect(await fs.readFile(path.join(h.root, '.trash/projG/plan.md'), 'utf8')).toBe('original\n');
    expect(text(await h.call('vault_read', { path: 'projG/plan.md' }))).toBe('concurrent\n');
  });
});

describe('truncatedHint names what cut the result', () => {
  it('the caller limit: raise it or narrow', () => {
    const hint = truncatedHint(10, 'limit', 10);
    expect(hint).toContain('your limit of 10');
    expect(hint).toContain(`raise limit (up to ${MAX_SEARCH_RESULTS})`);
    expect(hint).toContain('pathPrefix');
  });

  it('the caller limit already at the maximum: only narrow', () => {
    const hint = truncatedHint(MAX_SEARCH_RESULTS, 'limit', MAX_SEARCH_RESULTS);
    expect(hint).toContain('limit');
    expect(hint).not.toContain('raise limit');
    expect(hint).toContain('pathPrefix');
  });

  it('the result budget: narrow, raising limit does not help', () => {
    const hint = truncatedHint(20, 'budget', MAX_SEARCH_RESULTS);
    expect(hint).toContain('did not fit the result size');
    expect(hint).not.toContain('raise limit');
    expect(hint).toContain('pathPrefix');
  });

  it('the scan limit of a filtered search: narrow, raising limit does not help', () => {
    const hint = truncatedHint(5, 'scan', 10);
    expect(hint).toContain('scan limit');
    expect(hint).not.toContain('raise limit');
    expect(hint).toContain('pathPrefix');
  });
});
