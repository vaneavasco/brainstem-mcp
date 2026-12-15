// The link graph is built once, in the background, as soon as the index is ready (instead of on
// the first call that needs it). `graph.stats().rebuilds` counts the builds.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import { VaultGraph } from '../../src/vault/graph.ts';
import {
  createLocalRuntime,
  type IndexCacheOption,
  type LocalRuntimeOptions,
} from '../../src/vault/runtime.ts';
import { startHarness } from '../tools/harness.ts';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-graph-warm-'));
  await fs.writeFile(path.join(root, 'hub.md'), '# hub\n[[a]]\n');
  await fs.writeFile(path.join(root, 'a.md'), '# a\n[[hub]]\n');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** Two turns of the event loop's check phase: the scheduled warm runs in the first. */
async function turns(n = 2): Promise<void> {
  for (let i = 0; i < n; i += 1) await new Promise<void>((r) => setImmediate(r));
}

/** An adapter whose fill is held until the test lets it go (no fixed delay). */
function heldAdapter(): { create: typeof LocalFSAdapter.create; release: () => void } {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const create: typeof LocalFSAdapter.create = async (...args) => {
    const adapter = await LocalFSAdapter.create(...args);
    const batchRead = adapter.batchRead.bind(adapter);
    adapter.batchRead = async (paths) => {
      const result = await batchRead(paths);
      await held;
      return result;
    };
    return adapter;
  };
  return { create, release };
}

function brokenAdapter(): typeof LocalFSAdapter.create {
  return async (...args) => {
    const adapter = await LocalFSAdapter.create(...args);
    adapter.list = async () => {
      throw new Error('simulated: cannot list the vault');
    };
    return adapter;
  };
}

const base = (): LocalRuntimeOptions => ({ vaultPath: root, ripgrepPath: null, reconcileMs: 0 });

describe('the link graph is warmed when the index is ready', () => {
  it('deferred boot: one rebuild, with no graph call made', async () => {
    const runtime = await createLocalRuntime({ ...base(), deferIndex: true });
    try {
      await runtime.indexReady;
      await turns();
      expect(runtime.graph.stats().rebuilds).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it('blocking boot: one rebuild, with no graph call made', async () => {
    const runtime = await createLocalRuntime(base());
    try {
      await turns();
      expect(runtime.graph.stats().rebuilds).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it('a cache-validated fill: one rebuild', async () => {
    const cold = await createLocalRuntime({ ...base(), warmGraph: false });
    const entries = new Map(cold.index.all().map((e) => [e.path, e]));
    await cold.close();
    const indexCache: IndexCacheOption = {
      async load() {
        return { entries, skipped: 0 };
      },
      async save() {
        return { ok: true, durationMs: 1 };
      },
    };
    const runtime = await createLocalRuntime({
      ...base(),
      deferIndex: true,
      indexCache,
      indexCacheSaveIntervalMs: 0,
    });
    try {
      await runtime.indexReady;
      expect(runtime.indexCacheStats()?.entriesFromCache).toBe(2);
      await turns();
      expect(runtime.graph.stats().rebuilds).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it('warmGraph: false builds nothing', async () => {
    const runtime = await createLocalRuntime({ ...base(), deferIndex: true, warmGraph: false });
    try {
      await runtime.indexReady;
      await turns();
      expect(runtime.graph.stats().rebuilds).toBe(0);
      runtime.graph.backlinks('hub.md');
      expect(runtime.graph.stats().rebuilds).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it('close() right after indexReady: no rebuild', async () => {
    const runtime = await createLocalRuntime({ ...base(), deferIndex: true });
    await runtime.indexReady;
    await runtime.close();
    await turns();
    expect(runtime.graph.stats().rebuilds).toBe(0);
  });

  it('close() during the fill: no rebuild', async () => {
    const fill = heldAdapter();
    const runtime = await createLocalRuntime({
      ...base(),
      deferIndex: true,
      createAdapter: fill.create,
    });
    const closing = runtime.close();
    fill.release();
    await closing;
    await turns();
    expect(runtime.graph.stats().rebuilds).toBe(0);
  });

  it('a failed fill: no rebuild', async () => {
    const runtime = await createLocalRuntime({
      ...base(),
      deferIndex: true,
      createAdapter: brokenAdapter(),
    });
    try {
      await runtime.indexReady;
      await turns();
      expect(runtime.indexState().error).toBe(true);
      expect(runtime.graph.stats().rebuilds).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it('an error inside the warm is swallowed', async () => {
    const fill = heldAdapter();
    const runtime = await createLocalRuntime({
      ...base(),
      deferIndex: true,
      createAdapter: fill.create,
    });
    try {
      let attempts = 0;
      runtime.graph.warm = () => {
        attempts += 1;
        throw new Error('simulated: warm failed');
      };
      fill.release();
      await runtime.indexReady;
      await turns();
      expect(attempts).toBe(1);
      expect(runtime.indexState().ready).toBe(true);
    } finally {
      await runtime.close();
    }
  });

  it('a gated vault_links call that waited on the index: exactly one rebuild', async () => {
    const fill = heldAdapter();
    const h = await startHarness(undefined, null, root, {
      deferIndex: true,
      createAdapter: fill.create,
    });
    try {
      const tracker = h.runtime.calls;
      const run = tracker.run.bind(tracker);
      let entered: () => void = () => {};
      const parked = new Promise<void>((resolve) => {
        entered = resolve;
      });
      tracker.run = ((fn: Parameters<typeof run>[0]) => {
        entered();
        return run(fn);
      }) as typeof tracker.run;
      const pending = h.call('vault_links', { path: 'hub.md' });
      await parked;
      fill.release();
      const r = await pending;
      expect(r.isError).toBeFalsy();
      await turns();
      expect(h.runtime.graph.stats().rebuilds).toBe(1);
    } finally {
      fill.release();
      await h.close();
    }
  });

  describe('with a cache whose cold fill makes the boot save', () => {
    /** A cold cache (nothing to load) whose save yields to the event loop a few times, and
     *  records the graph's rebuild count when it starts and just before it resolves. */
    function savingCache(
      graphOf: () => { stats(): { rebuilds: number } },
      hold?: { entered: () => void; gate: Promise<void> },
    ): { cache: IndexCacheOption; seen: number[] } {
      const seen: number[] = [];
      return {
        seen,
        cache: {
          async load() {
            return { entries: null, skipped: 0 };
          },
          async save() {
            seen.push(graphOf().stats().rebuilds);
            hold?.entered();
            await hold?.gate;
            await turns(3);
            seen.push(graphOf().stats().rebuilds);
            return { ok: true, durationMs: 1 };
          },
        },
      };
    }

    it('blocking boot: the warm waits for the save, then builds once', async () => {
      // The save runs inside createLocalRuntime, before the runtime exists to be asked: the
      // graph's warm is observed on its prototype instead (restored in the finally).
      let warmCalls = 0;
      const realWarm = VaultGraph.prototype.warm;
      VaultGraph.prototype.warm = function (this: VaultGraph) {
        warmCalls += 1;
        realWarm.call(this);
      };
      const seen: number[] = [];
      const cache: IndexCacheOption = {
        async load() {
          return { entries: null, skipped: 0 };
        },
        async save() {
          seen.push(warmCalls);
          await turns(3);
          seen.push(warmCalls);
          return { ok: true, durationMs: 1 };
        },
      };
      try {
        const rt = await createLocalRuntime({
          ...base(),
          indexCache: cache,
          indexCacheSaveIntervalMs: 0,
        });
        try {
          expect(seen).toEqual([0, 0]);
          await turns();
          expect(warmCalls).toBe(1);
          expect(rt.graph.stats().rebuilds).toBe(1);
        } finally {
          await rt.close();
        }
      } finally {
        VaultGraph.prototype.warm = realWarm;
      }
    });

    it('deferred boot: the warm waits for the save, then builds once', async () => {
      const holder: { rt?: Awaited<ReturnType<typeof createLocalRuntime>> } = {};
      const { cache, seen } = savingCache(
        () => holder.rt?.graph ?? { stats: () => ({ rebuilds: 0 }) },
      );
      const rt = await createLocalRuntime({
        ...base(),
        deferIndex: true,
        indexCache: cache,
        indexCacheSaveIntervalMs: 0,
      });
      holder.rt = rt;
      try {
        await rt.indexReady;
        expect(seen).toEqual([0, 0]);
        await turns();
        expect(rt.graph.stats().rebuilds).toBe(1);
      } finally {
        await rt.close();
      }
    });

    it('a gated call that waited builds the graph before the warm runs: one build', async () => {
      const fill = heldAdapter();
      const holder: { rt?: Awaited<ReturnType<typeof createLocalRuntime>> } = {};
      const { cache } = savingCache(() => holder.rt?.graph ?? { stats: () => ({ rebuilds: 0 }) });
      const h = await startHarness(undefined, null, root, {
        deferIndex: true,
        createAdapter: fill.create,
        indexCache: cache,
        indexCacheSaveIntervalMs: 0,
      });
      holder.rt = h.runtime;
      try {
        const tracker = h.runtime.calls;
        const run = tracker.run.bind(tracker);
        let entered: () => void = () => {};
        const parked = new Promise<void>((resolve) => {
          entered = resolve;
        });
        tracker.run = ((fn: Parameters<typeof run>[0]) => {
          entered();
          return run(fn);
        }) as typeof tracker.run;
        // The order, observed: the call has already built the graph when the warm gets to run
        // (a warm that ran first would see 0 here).
        const warmSaw: number[] = [];
        const warm = h.runtime.graph.warm.bind(h.runtime.graph);
        h.runtime.graph.warm = () => {
          warmSaw.push(h.runtime.graph.stats().rebuilds);
          warm();
        };
        const pending = h.call('vault_links', { path: 'hub.md' });
        await parked;
        fill.release();
        const r = await pending;
        expect(r.isError).toBeFalsy();
        await turns();
        expect(warmSaw).toEqual([1]);
        expect(h.runtime.graph.stats().rebuilds).toBe(1);
      } finally {
        fill.release();
        await h.close();
      }
    });

    it('close() during the boot save: no rebuild, nothing scheduled afterwards', async () => {
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let inSave: () => void = () => {};
      const saving = new Promise<void>((resolve) => {
        inSave = resolve;
      });
      const holder: { rt?: Awaited<ReturnType<typeof createLocalRuntime>> } = {};
      const { cache } = savingCache(() => holder.rt?.graph ?? { stats: () => ({ rebuilds: 0 }) }, {
        entered: inSave,
        gate,
      });
      const rt = await createLocalRuntime({
        ...base(),
        deferIndex: true,
        indexCache: cache,
        indexCacheSaveIntervalMs: 0,
      });
      holder.rt = rt;
      await saving;
      const closing = rt.close();
      open();
      await closing;
      await turns(3);
      expect(rt.graph.stats().rebuilds).toBe(0);
    });
  });
});
