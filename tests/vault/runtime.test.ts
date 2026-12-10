import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import type { ReconcileResult } from '../../src/vault/frontmatter-index.ts';
import {
  createLocalRuntime,
  DEFAULT_VAULT_SETTINGS,
  watchErrorCode,
} from '../../src/vault/runtime.ts';
import { proveWatching, skipWithoutFreeWatches } from '../helpers/watch-ready.ts';

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-runtime-'));
  await fs.writeFile(path.join(root, 'seed.md'), '---\ntype: seed\n---\n');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('createLocalRuntime', () => {
  it('builds adapter + index with defaults and closes cleanly', async () => {
    const runtime = await createLocalRuntime({ vaultPath: root, ripgrepPath: null });
    expect(runtime.adapter.capabilities().watch).toBe(true);
    expect(runtime.index.get('seed.md')?.frontmatter).toEqual({ type: 'seed' });
    expect(runtime.settings).toEqual(DEFAULT_VAULT_SETTINGS);
    expect(runtime.settings.dailyNotes.format).toBe('yyyy-MM-dd');
    expect(runtime.now()).toBeInstanceOf(Date);
    expect(runtime.caches).toEqual({});
    await runtime.close();
  });

  it('applies partial settings overrides deeply', async () => {
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      settings: {
        dailyNotes: { folder: 'journal', timezone: 'Europe/Chisinau' } as never,
        requiredFrontmatter: ['type'],
      },
    });
    expect(runtime.settings.dailyNotes).toEqual({
      folder: 'journal',
      format: 'yyyy-MM-dd',
      template: null,
      timezone: 'Europe/Chisinau',
    });
    expect(runtime.settings.requiredFrontmatter).toEqual(['type']);
    await runtime.close();
  });
});

describe('index budget', () => {
  it('says so at boot when the vault is already larger than the budget, once', async () => {
    const warnings: { bytes: number; budgetBytes: number }[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexBudgetBytes: 10, // any real vault is over this: the index grew past it DURING the build
      onIndexOverBudget: (w) => warnings.push(w),
    });
    try {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.budgetBytes).toBe(10);
      expect(warnings[0]?.bytes).toBe(runtime.index.byteSize());
      await runtime.adapter.write('another.md', '# one more\n');
      runtime.index.applyNote(await runtime.adapter.read('another.md'));
      expect(warnings).toHaveLength(1); // still over: not a new episode
    } finally {
      await runtime.close();
    }
  });

  it('stays quiet under the budget', async () => {
    const warnings: unknown[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      onIndexOverBudget: (w) => warnings.push(w),
    });
    await runtime.close();
    expect(warnings).toEqual([]);
  });
});

/**
 * A real adapter whose watcher is a stub: it never touches the OS, so a machine with no free
 * watches reports no error of its own, and the runtime's answer to every watcher error (a pass)
 * cannot colour a test that counts passes. `fail` reports an error as the real watcher would.
 * `watchReady` never resolves, so the pass that follows the watcher's
 * first scan cannot stand in for the pass a test is waiting for.
 */
function adapterWithWatcherErrors(): {
  createAdapter: typeof LocalFSAdapter.create;
  fail: (error: unknown) => void;
} {
  let onWatcherError: ((error: unknown) => void) | undefined;
  return {
    createAdapter: async (...args) => {
      const adapter = await LocalFSAdapter.create(...args);
      adapter.watch = (_onChange, onError) => {
        onWatcherError = onError;
        return () => {};
      };
      adapter.watchReady = () => new Promise<void>(() => {});
      return adapter;
    },
    fail: (error) => onWatcherError?.(error),
  };
}

describe('background reconcile', () => {
  async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  it('runs on a timer and reports through onReconcile', async () => {
    const calls: ReconcileResult[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 30,
      onReconcile: (r) => calls.push(r),
    });
    try {
      await waitFor(() => calls.length >= 2);
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(runtime.index.reconciledAt).toBeInstanceOf(Date);
    } finally {
      await runtime.close();
    }
  });

  it('reconcileMs: 0 disables the timer', async () => {
    const calls: ReconcileResult[] = [];
    // A watcher whose first scan never ends: the pass that follows it is not the timer's, and
    // must not stand in for one here.
    const watcher = adapterWithWatcherErrors();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      createAdapter: watcher.createAdapter,
      onReconcile: (r) => calls.push(r),
    });
    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(calls).toEqual([]);
      expect(runtime.index.reconciledAt).toBeNull();
    } finally {
      await runtime.close();
    }
  });

  it('close() stops the timer — no further reconciles after closing', async () => {
    const calls: ReconcileResult[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 30,
      onReconcile: (r) => calls.push(r),
    });
    await waitFor(() => calls.length >= 1);
    await runtime.close();
    const countAtClose = calls.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(calls.length).toBe(countAtClose);
  });

  it('never runs two passes at once: a tick during a pass is skipped', async () => {
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 15,
    });
    try {
      let inFlight = 0;
      let peakInFlight = 0;
      let calls = 0;
      const original = runtime.index.reconcile.bind(runtime.index);
      runtime.index.reconcile = (async (adapter) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        calls += 1;
        await new Promise((r) => setTimeout(r, 100));
        try {
          return await original(adapter);
        } finally {
          inFlight -= 1;
        }
      }) as typeof runtime.index.reconcile;

      await waitFor(() => calls >= 2, 2000);
      expect(peakInFlight).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it('a storm of watcher errors costs at most two passes, and close() waits for the one in flight', async () => {
    const watcher = adapterWithWatcherErrors();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      createAdapter: watcher.createAdapter,
    });
    let started = 0;
    let finished = 0;
    const original = runtime.index.reconcile.bind(runtime.index);
    runtime.index.reconcile = (async (adapter) => {
      started += 1;
      await new Promise((r) => setTimeout(r, 60));
      const result = await original(adapter);
      finished += 1;
      return result;
    }) as typeof runtime.index.reconcile;
    for (let i = 0; i < 25; i += 1) watcher.fail(new Error('no space left on device'));
    await waitFor(() => started >= 1);
    await runtime.close();
    expect(finished).toBe(started); // nothing was left running behind close()
    expect(started).toBeLessThanOrEqual(2);
    const atClose = started;
    watcher.fail(new Error('late'));
    await new Promise((r) => setTimeout(r, 100));
    expect(started).toBe(atClose);
  });

  it('a watcher error inside the gap is answered by one trailing pass, never dropped', async () => {
    const watcher = adapterWithWatcherErrors();
    const calls: ReconcileResult[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0, // no timer to rescue a lost trigger
      reconcileMinGapMs: 300,
      createAdapter: watcher.createAdapter,
      onReconcile: (r) => calls.push(r),
    });
    try {
      watcher.fail(new Error('overflow'));
      await waitFor(() => calls.length === 1);
      // events were lost AFTER that pass took its listing: this one must still be answered
      watcher.fail(new Error('overflow again'));
      watcher.fail(new Error('and again'));
      expect(calls.length).toBe(1);
      await waitFor(() => calls.length >= 2);
      expect(calls.length).toBe(2);
      await new Promise((r) => setTimeout(r, 400));
      expect(calls.length).toBe(2); // one trailing pass for the burst, not one per error
    } finally {
      await runtime.close();
    }
  });

  it('onWatchError gets the first error, then at most one per gap', async () => {
    const watcher = adapterWithWatcherErrors();
    const reported: unknown[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      reconcileMinGapMs: 150,
      createAdapter: watcher.createAdapter,
      onWatchError: (e) => reported.push(e),
    });
    try {
      const first = new Error('overflow');
      watcher.fail(first);
      for (let i = 0; i < 24; i += 1) watcher.fail(new Error(`again ${i}`));
      expect(reported).toEqual([first]);
      // Failures keep arriving until one is let through after the gap (bounded, no fixed sleep).
      await waitFor(() => {
        watcher.fail(new Error('after the gap'));
        return reported.length === 2;
      }, 3000);
      expect(reported.length).toBe(2);
      expect(reported[0]).toBe(first);
    } finally {
      await runtime.close();
    }
  });

  it('the report throttle is per code: a failure and then WATCH_RESUMED inside the gap are both delivered, once each', async () => {
    const watcher = adapterWithWatcherErrors();
    const reported: string[] = [];
    const coded = (code: string) => Object.assign(new Error(code), { code });
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      reconcileMinGapMs: 60_000, // everything below is inside one gap
      createAdapter: watcher.createAdapter,
      onWatchError: (e) => reported.push(watchErrorCode(e)),
    });
    try {
      watcher.fail(coded('ENOSPC'));
      watcher.fail(coded('ENOSPC'));
      watcher.fail(coded('WATCH_RESUMED'));
      watcher.fail(coded('WATCH_RESUMED'));
      watcher.fail(new Error('no code'));
      watcher.fail(new Error('no code either'));
      expect(reported).toEqual(['ENOSPC', 'WATCH_RESUMED', 'unknown']);
    } finally {
      await runtime.close();
    }
  });

  it('an onWatchError that throws still leaves the pass requested', async () => {
    const watcher = adapterWithWatcherErrors();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      createAdapter: watcher.createAdapter,
      onWatchError: () => {
        throw new Error('logger down');
      },
    });
    try {
      watcher.fail(new Error('overflow'));
      await waitFor(() => runtime.index.reconciledAt !== null);
      expect(runtime.index.reconciledAt).toBeInstanceOf(Date);
    } finally {
      await runtime.close();
    }
  });

  it('the gap counts from the end of a pass: a pass longer than the gap does not run back to back', async () => {
    const watcher = adapterWithWatcherErrors();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      reconcileMinGapMs: 120,
      createAdapter: watcher.createAdapter,
    });
    const starts: number[] = [];
    const ends: number[] = [];
    const original = runtime.index.reconcile.bind(runtime.index);
    runtime.index.reconcile = (async (adapter) => {
      starts.push(Date.now());
      await new Promise((r) => setTimeout(r, 200)); // longer than the gap
      const result = await original(adapter);
      ends.push(Date.now());
      return result;
    }) as typeof runtime.index.reconcile;
    const storm = setInterval(() => watcher.fail(new Error('still failing')), 10);
    try {
      await waitFor(() => starts.length >= 3, 4000);
    } finally {
      clearInterval(storm);
      await runtime.close();
    }
    for (let i = 1; i < starts.length; i += 1) {
      expect((starts[i] ?? 0) - (ends[i - 1] ?? 0)).toBeGreaterThanOrEqual(100);
    }
  });

  it('a reporting callback that throws does not turn a good pass into a failed one', async () => {
    let failures = 0;
    let reports = 0;
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 20,
      onReconcile: () => {
        reports += 1;
        throw new Error('logger down');
      },
      onReconcileError: () => {
        failures += 1;
      },
    });
    try {
      await waitFor(() => reports >= 2);
      expect(failures).toBe(0);
    } finally {
      await runtime.close();
    }
  });

  it('a failing pass is reported without the error and does not stop the timer', async () => {
    let failures = 0;
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 20,
      onReconcileError: (...args: unknown[]) => {
        expect(args).toEqual([]); // an fs error carries an absolute path: it never reaches a logger
        failures += 1;
      },
    });
    try {
      runtime.index.reconcile = (async () => {
        throw new Error("ENOENT: no such file or directory, stat '/abs/secret/path.md'");
      }) as typeof runtime.index.reconcile;
      await waitFor(() => failures >= 2);
      expect(failures).toBeGreaterThanOrEqual(2);
    } finally {
      await runtime.close();
    }
  });

  it('keeps the index while the vault folder is away, and re-reads a note changed meanwhile', async (ctx) => {
    await fs.writeFile(path.join(root, 'n.md'), '---\nv: 1\n---\n');
    const away = `${root}-away`;
    let reconcileErrors = 0;
    // Polling on Windows, which refuses to rename a folder that is being watched, and on macOS:
    // in two CI runs there, a note changed while the vault folder was at another path was not
    // reported after the folder came back, so only the timed reconcile (off here) would pick it
    // up. Linux keeps the native route: its watch says the folder went away.
    const polling = process.platform === 'win32' || process.platform === 'darwin';
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      reconcileMinGapMs: 0,
      watchPollMs: polling ? 50 : null,
      createAdapter: (p, o) => LocalFSAdapter.create(p, { ...o, watchRetryMs: 50 }),
      onReconcileError: () => {
        reconcileErrors += 1;
      },
    });
    let moved = false;
    try {
      // Native events on Linux: a machine with no free OS watches cannot run it.
      await runtime.adapter.watchReady?.();
      skipWithoutFreeWatches(ctx, runtime.adapter.watchStats?.());
      await proveWatching({
        write: (name) => fs.writeFile(path.join(root, name), 'x'),
        seen: (name) => runtime.index.get(name) !== undefined,
        stats: () => runtime.adapter.watchStats?.(),
      });
      const before = runtime.index.size();
      const oldSize = runtime.index.get('n.md')?.size;
      await fs.rename(root, away);
      moved = true;
      // Something changes in the folder while it is away.
      await fs.writeFile(path.join(away, 'n.md'), '---\nv: 2\n---\nchanged while away\n');
      // The watcher loses the root and asks for a reconcile, which fails without touching the
      // index.
      await waitFor(() => reconcileErrors >= 1, 10_000);
      expect(reconcileErrors).toBeGreaterThanOrEqual(1);
      expect(runtime.index.size()).toBe(before);
      await fs.rename(away, root);
      moved = false;
      await waitFor(() => runtime.index.get('n.md')?.size !== oldSize, 10_000);
      expect(runtime.index.get('n.md')?.frontmatter).toEqual({ v: 2 });
      expect(runtime.index.size()).toBe(before);
    } finally {
      if (moved) await fs.rename(away, root);
      await runtime.close();
    }
  }, 30_000);

  it('triggers one reconcile when the adapter watcher reports an error', async () => {
    const watcher = adapterWithWatcherErrors();
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0, // isolate the watcher-error trigger from the timer
      createAdapter: watcher.createAdapter,
    });
    try {
      expect(runtime.index.reconciledAt).toBeNull();
      watcher.fail(new Error('simulated watcher overflow'));
      await waitFor(() => runtime.index.reconciledAt !== null);
      expect(runtime.index.reconciledAt).toBeInstanceOf(Date);
    } finally {
      await runtime.close();
    }
  });
});

describe('the pass that follows the watcher first scan (no deferred index)', () => {
  function gated() {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createAdapter: typeof LocalFSAdapter.create = async (...args) => {
      const adapter = await LocalFSAdapter.create(...args);
      // a stub watcher, so a machine without free OS watches reports no error (and so no pass)
      adapter.watch = () => () => {};
      adapter.watchReady = () => gate;
      return adapter;
    };
    return { createAdapter, release };
  }
  const settle = () => new Promise((r) => setTimeout(r, 100));

  it('runs exactly one pass once watchReady resolves, and none before', async () => {
    const g = gated();
    const passes: unknown[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      createAdapter: g.createAdapter,
      onReconcile: (r) => passes.push(r),
    });
    try {
      await settle();
      expect(passes).toHaveLength(0);
      g.release();
      const deadline = Date.now() + 3000;
      while (passes.length === 0 && Date.now() < deadline) await settle();
      await settle();
      expect(passes).toHaveLength(1);
    } finally {
      g.release();
      await runtime.close();
    }
  });

  it('close() before watchReady resolves means no pass', async () => {
    const g = gated();
    const passes: unknown[] = [];
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      createAdapter: g.createAdapter,
      onReconcile: (r) => passes.push(r),
    });
    await runtime.close();
    g.release();
    await settle();
    expect(passes).toHaveLength(0);
  });
});
