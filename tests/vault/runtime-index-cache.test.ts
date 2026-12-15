// The machine-local index cache (ADR 0008 amendment, phase 4), as wired into createLocalRuntime:
// loading it into the deferred fill, deciding whether to save once ready, the hourly timer, and
// the bounded save on close(). src/storage/local-cache.ts has its own unit tests (real files,
// real NDJSON); this file fakes IndexCacheOption so the runtime's own decisions are exercised in
// isolation and without real disk I/O or a real hour of wall-clock time.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HTTP_INDEX_CACHE_SAVE_BUDGET_MS } from '../../src/storage/limits.ts';
import { createIndexCacheHandle } from '../../src/storage/local-cache.ts';
import { INDEX_CACHE_SCHEMA, type IndexEntry } from '../../src/vault/frontmatter-index.ts';
import {
  createLocalRuntime,
  type IndexCacheOption,
  indexCacheHealth,
} from '../../src/vault/runtime.ts';

let root: string;
const NOTES = 40;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-runtime-cache-'));
  for (let i = 0; i < NOTES; i += 1) {
    await fs.writeFile(path.join(root, `n${i}.md`), `---\nn: ${i}\n---\nbody ${i}`);
  }
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

interface FakeCache {
  cache: IndexCacheOption;
  saveCalls: { count: number; budgetMs?: number }[];
  loadCalls: number;
}

function fakeIndexCache(
  loadResult: { entries: Map<string, IndexEntry> | null; rejected?: string; skipped?: number } = {
    entries: null,
  },
  saveResult: { ok: boolean; reason?: string } = { ok: true },
): FakeCache {
  const saveCalls: { count: number; budgetMs?: number }[] = [];
  let loadCalls = 0;
  return {
    saveCalls,
    get loadCalls() {
      return loadCalls;
    },
    cache: {
      async load() {
        loadCalls += 1;
        return { ...loadResult, skipped: loadResult.skipped ?? 0 };
      },
      async save(_entries, count, opts) {
        saveCalls.push({ count, budgetMs: opts?.budgetMs });
        return { ok: saveResult.ok, reason: saveResult.reason, durationMs: 1 };
      },
    },
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  if (!cond()) throw new Error('timed out waiting for condition');
}

describe('createLocalRuntime without an indexCache option', () => {
  it('indexCacheStats() is undefined, and the cache reports "off": a boot that never wires one is unaffected', async () => {
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
    });
    try {
      expect(runtime.indexCacheStats()).toBeUndefined();
      expect(indexCacheHealth(runtime.indexCacheStats())).toBe('off');
    } finally {
      await runtime.close();
    }
  });
});

describe('createLocalRuntime({ deferIndex: true, indexCache })', () => {
  it('loads the cache before the fill reads anything, and reports the hit/miss counts', async () => {
    // Build once, cold, to get real IndexEntry objects whose size/modifiedAt match the files on
    // disk (they have not changed since).
    const cold = await createLocalRuntime({ vaultPath: root, ripgrepPath: null, reconcileMs: 0 });
    const allEntries = new Map(cold.index.all().map((e) => [e.path, e]));
    await cold.close();

    const fake = fakeIndexCache({ entries: allEntries });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: fake.cache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      await runtime.indexReady;
      expect(fake.loadCalls).toBe(1);
      expect(runtime.indexCacheStats()).toEqual({
        used: true,
        entriesFromCache: NOTES,
        entriesRead: 0,
        skipped: 0,
      });
      expect(runtime.index.size()).toBe(NOTES);
    } finally {
      await runtime.close();
    }
  });

  it('a rejected cache is reported (rejected reason, used: false, everything read from disk)', async () => {
    const { cache } = fakeIndexCache({ entries: null, rejected: 'schema mismatch (example)' });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      await runtime.indexReady;
      expect(runtime.indexCacheStats()).toEqual({
        used: false,
        entriesFromCache: 0,
        entriesRead: NOTES,
        skipped: 0,
        rejected: 'schema mismatch (example)',
      });
    } finally {
      await runtime.close();
    }
  });

  it('saves once after ready when the cache was absent', async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      await runtime.indexReady;
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]?.count).toBe(NOTES);
    } finally {
      await runtime.close();
    }
  });

  it('does NOT save after ready when the cache was already fully accurate (0% stale)', async () => {
    const cold = await createLocalRuntime({ vaultPath: root, ripgrepPath: null, reconcileMs: 0 });
    const allEntries = new Map(cold.index.all().map((e) => [e.path, e]));
    await cold.close();

    const { cache, saveCalls } = fakeIndexCache({ entries: allEntries });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      await runtime.indexReady;
      expect(saveCalls).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });

  it('saves once after ready when more than the stale-fraction threshold had to be read from disk', async () => {
    const cold = await createLocalRuntime({ vaultPath: root, ripgrepPath: null, reconcileMs: 0 });
    const allEntries = new Map(cold.index.all().map((e) => [e.path, e]));
    await cold.close();
    allEntries.delete('n0.md'); // 1 of 40 = 2.5%, above the default 1% threshold

    const { cache, saveCalls } = fakeIndexCache({ entries: allEntries });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      await runtime.indexReady;
      expect(saveCalls).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  it('a save that had to leave racy entries out is repeated once their window has passed', async () => {
    // A fresh import: every note was modified "now", so the first save can keep none of them.
    let racyLeft = NOTES;
    const saves: number[] = [];
    const cache: IndexCacheOption = {
      async load() {
        return { entries: null, skipped: 0 };
      },
      async save() {
        saves.push(racyLeft);
        const racySkipped = racyLeft;
        racyLeft = 0; // by the second save the notes have been quiet long enough
        return { ok: true, durationMs: 1, racySkipped };
      },
    };
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
      indexCacheRacyResaveMs: 40,
    });
    try {
      await runtime.indexReady;
      expect(saves).toEqual([NOTES]);
      await waitFor(() => saves.length === 2);
      await new Promise((r) => setTimeout(r, 150));
      expect(saves).toEqual([NOTES, 0]); // complete now: no third save
    } finally {
      await runtime.close();
    }
    expect(saves).toHaveLength(2); // and close() has nothing left to write
  });

  it('close() cancels a pending racy re-save instead of waiting for it', async () => {
    const saves: number[] = [];
    const cache: IndexCacheOption = {
      async load() {
        return { entries: null, skipped: 0 };
      },
      async save() {
        saves.push(1);
        return { ok: true, durationMs: 1, racySkipped: 5 };
      },
    };
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
      indexCacheRacyResaveMs: 60_000,
    });
    await runtime.indexReady;
    const started = performance.now();
    await runtime.close();
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(saves).toHaveLength(1); // still inside the window: a save now would skip them again
  });

  it('never saves when the build fails', async () => {
    const brokenAdapter: Parameters<typeof createLocalRuntime>[0]['createAdapter'] = async (
      ...args
    ) => {
      const { LocalFSAdapter } = await import('../../src/storage/local-fs.ts');
      const adapter = await LocalFSAdapter.create(...args);
      adapter.list = async () => {
        throw new Error('simulated: cannot list the vault');
      };
      return adapter;
    };
    const { cache, saveCalls } = fakeIndexCache();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      createAdapter: brokenAdapter,
      settleRetryMs: [5],
    });
    try {
      await runtime.indexReady;
      expect(runtime.indexState().error).toBe(true);
      expect(saveCalls).toHaveLength(0);
    } finally {
      await runtime.close();
    }
  });

  it('close() saves when the index changed since the last save', async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null }); // absent -> 1 save right after ready
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
    });
    await runtime.indexReady;
    expect(saveCalls).toHaveLength(1); // the post-fill save
    runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 12345 });
    await runtime.close();
    expect(saveCalls).toHaveLength(2); // the shutdown save, because the version moved on
  });

  it('close() does NOT save again when nothing changed since the last save', async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
    });
    await runtime.indexReady;
    expect(saveCalls).toHaveLength(1);
    await runtime.close();
    expect(saveCalls).toHaveLength(1); // unchanged since the post-fill save: close() writes nothing
  });

  it("close({ reason: 'client-dead' }) skips a save above the dead-client threshold", async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
      indexCacheDeadClientSkipNotes: 1, // this vault (40 notes) is "large" for this test
    });
    await runtime.indexReady;
    expect(saveCalls).toHaveLength(1); // post-fill save still happened
    runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 1 });
    await runtime.close({ reason: 'client-dead' });
    expect(saveCalls).toHaveLength(1); // the shutdown save was skipped outright
  });

  it("close({ reason: 'client-dead' }) still saves when the index is below the threshold", async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
      indexCacheDeadClientSkipNotes: 1_000_000,
    });
    await runtime.indexReady;
    expect(saveCalls).toHaveLength(1);
    runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 1 });
    await runtime.close({ reason: 'client-dead' });
    expect(saveCalls).toHaveLength(2);
  });

  it("close()'s save is given indexCacheShutdownBudgetMs", async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
      indexCacheShutdownBudgetMs: 1234,
    });
    await runtime.indexReady;
    runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 1 });
    await runtime.close();
    expect(saveCalls.at(-1)?.budgetMs).toBe(1234);
  });

  it('the hourly timer (shortened for the test) saves again once the index has changed', async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 20,
    });
    try {
      await runtime.indexReady;
      expect(saveCalls).toHaveLength(1); // the post-fill save
      runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 777 });
      await waitFor(() => saveCalls.length >= 2);
      expect(saveCalls).toHaveLength(2);
    } finally {
      await runtime.close();
    }
  });

  it('the hourly timer does not save when nothing changed', async () => {
    const { cache, saveCalls } = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 20,
    });
    try {
      await runtime.indexReady;
      expect(saveCalls).toHaveLength(1);
      await new Promise((r) => setTimeout(r, 80)); // several ticks' worth
      expect(saveCalls).toHaveLength(1);
    } finally {
      await runtime.close();
    }
  });

  it('onIndexCacheSaved / onIndexCacheSaveError fire for the corresponding outcome', async () => {
    const saved: { count: number }[] = [];
    const errors: string[] = [];
    const { cache } = fakeIndexCache(
      { entries: null },
      { ok: false, reason: 'disk full (example)' },
    );
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      deferIndex: true,
      indexCache: cache,
      indexCacheSaveIntervalMs: 0,
      onIndexCacheSaved: (info) => saved.push(info),
      onIndexCacheSaveError: (reason) => errors.push(reason),
    });
    try {
      await runtime.indexReady;
      expect(saved).toEqual([]);
      expect(errors).toEqual(['disk full (example)']);
    } finally {
      await runtime.close();
    }
  });
});

/** Wraps the real adapter so a test can count the notes the fill read from disk. */
function countingAdapter(): {
  createAdapter: NonNullable<Parameters<typeof createLocalRuntime>[0]['createAdapter']>;
  readPaths: string[];
} {
  const readPaths: string[] = [];
  return {
    readPaths,
    createAdapter: async (...args) => {
      const { LocalFSAdapter } = await import('../../src/storage/local-fs.ts');
      const adapter = await LocalFSAdapter.create(...args);
      const batchRead = adapter.batchRead.bind(adapter);
      adapter.batchRead = async (paths) => {
        readPaths.push(...paths);
        return batchRead(paths);
      };
      return adapter;
    },
  };
}

async function coldEntries(): Promise<Map<string, IndexEntry>> {
  const cold = await createLocalRuntime({ vaultPath: root, ripgrepPath: null, reconcileMs: 0 });
  try {
    return new Map(cold.index.all().map((e) => [e.path, e]));
  } finally {
    await cold.close();
  }
}

describe('createLocalRuntime({ deferIndex: false, indexCache }): the blocking boot', () => {
  it('takes every note from an accurate cache and reads none from disk', async () => {
    const fake = fakeIndexCache({ entries: await coldEntries() });
    const counting = countingAdapter();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexCache: fake.cache,
      indexCacheSaveIntervalMs: 0,
      createAdapter: counting.createAdapter,
    });
    try {
      expect(counting.readPaths).toEqual([]);
      expect(fake.loadCalls).toBe(1);
      expect(runtime.indexCacheStats()).toEqual({
        used: true,
        entriesFromCache: NOTES,
        entriesRead: 0,
        skipped: 0,
      });
      expect(indexCacheHealth(runtime.indexCacheStats())).toBe('used');
      expect(runtime.index.size()).toBe(NOTES);
      expect(runtime.indexState()).toEqual({ ready: true, done: NOTES, total: NOTES });
      expect(fake.saveCalls).toHaveLength(0); // the cache was already accurate
    } finally {
      await runtime.close();
    }
  });

  it('fills from disk when there is no cache, and saves once before it returns', async () => {
    const fake = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexCache: fake.cache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      // the boot waits on it, so it keeps to the HTTP server's short budget
      expect(fake.saveCalls).toEqual([{ count: NOTES, budgetMs: HTTP_INDEX_CACHE_SAVE_BUDGET_MS }]);
      expect(runtime.indexCacheStats()).toEqual({
        used: false,
        entriesFromCache: 0,
        entriesRead: NOTES,
        skipped: 0,
      });
      expect(indexCacheHealth(runtime.indexCacheStats())).toBe('built');
    } finally {
      await runtime.close();
    }
    expect(fake.saveCalls).toHaveLength(1); // nothing changed since: close() writes nothing
  });

  it('reads a note from disk when its cached entry is stale (another size or time)', async () => {
    const entries = await coldEntries();
    await fs.writeFile(path.join(root, 'n0.md'), '---\nn: changed\n---\na longer body than before');
    const fake = fakeIndexCache({ entries });
    const counting = countingAdapter();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexCache: fake.cache,
      indexCacheSaveIntervalMs: 0,
      createAdapter: counting.createAdapter,
    });
    try {
      expect(counting.readPaths).toEqual(['n0.md']);
      expect(runtime.indexCacheStats()).toMatchObject({
        entriesFromCache: NOTES - 1,
        entriesRead: 1,
      });
      expect(runtime.index.get('n0.md')?.frontmatter).toEqual({ n: 'changed' });
    } finally {
      await runtime.close();
    }
  });

  it('close() saves when the index changed since the last save, within the shutdown budget', async () => {
    const fake = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexCache: fake.cache,
      indexCacheSaveIntervalMs: 0,
      indexCacheShutdownBudgetMs: 1234,
    });
    expect(fake.saveCalls).toHaveLength(1); // the post-fill save
    runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 4321 });
    await runtime.close();
    expect(fake.saveCalls).toHaveLength(2);
    expect(fake.saveCalls[1]?.budgetMs).toBe(1234);
  });

  it('the hourly timer saves again once the index has changed', async () => {
    const fake = fakeIndexCache({ entries: null });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexCache: fake.cache,
      indexCacheSaveIntervalMs: 20,
    });
    try {
      expect(fake.saveCalls).toHaveLength(1);
      runtime.index.upsert({ ...(runtime.index.get('n0.md') as IndexEntry), wordCount: 777 });
      await waitFor(() => fake.saveCalls.length >= 2);
    } finally {
      await runtime.close();
    }
  });

  it('a save that never settles holds the boot only for its budget, and close() too', async () => {
    const budgets: (number | undefined)[] = [];
    const stuck: IndexCacheOption = {
      async load() {
        return { entries: null, skipped: 0 };
      },
      save(_entries, _count, opts) {
        budgets.push(opts?.budgetMs);
        return new Promise(() => {}); // a stuck cache volume
      },
    };
    const started = performance.now();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexCache: stuck,
      indexCacheSaveIntervalMs: 0,
      indexCacheBootSaveBudgetMs: 50,
      indexCacheShutdownBudgetMs: 50,
    });
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(runtime.indexState().ready).toBe(true);
    expect(budgets).toEqual([50]); // the save was asked to keep to the same budget
    const closing = performance.now();
    await runtime.close(); // nothing saved yet: close() tries again, also bounded
    expect(performance.now() - closing).toBeLessThan(1_500);
    expect(budgets).toEqual([50, 50]);
  });

  it('ignores a cache file written under another schema number: fills from disk, reports "built"', async () => {
    // The notes must be older than the cache's racy window, or the first save leaves them out.
    const past = new Date(Date.now() - 60 * 60 * 1000);
    for (let i = 0; i < NOTES; i += 1) await fs.utimes(path.join(root, `n${i}.md`), past, past);
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-runtime-cache-dir-'));
    try {
      const handle = (): IndexCacheOption => createIndexCacheHandle(cacheDir, 'k', 'test');
      const first = await createLocalRuntime({
        vaultPath: root,
        ripgrepPath: null,
        reconcileMs: 0,
        indexCache: handle(),
        indexCacheSaveIntervalMs: 0,
      });
      await first.close();
      const file = path.join(cacheDir, `index-v${INDEX_CACHE_SCHEMA}.ndjson`);
      const [header, ...lines] = (await fs.readFile(file, 'utf8')).split('\n');
      expect(lines.filter((l) => l !== '')).toHaveLength(NOTES);
      const other = { ...JSON.parse(header as string), schema: INDEX_CACHE_SCHEMA + 1 };
      await fs.writeFile(file, [JSON.stringify(other), ...lines].join('\n'));

      const counting = countingAdapter();
      const second = await createLocalRuntime({
        vaultPath: root,
        ripgrepPath: null,
        reconcileMs: 0,
        indexCache: handle(),
        indexCacheSaveIntervalMs: 0,
        createAdapter: counting.createAdapter,
      });
      try {
        expect(counting.readPaths).toHaveLength(NOTES);
        expect(second.indexCacheStats()).toMatchObject({
          used: false,
          entriesFromCache: 0,
          entriesRead: NOTES,
        });
        expect(second.indexCacheStats()?.rejected).toMatch(/schema/);
        expect(indexCacheHealth(second.indexCacheStats())).toBe('built');
      } finally {
        await second.close();
      }
    } finally {
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  });
});
