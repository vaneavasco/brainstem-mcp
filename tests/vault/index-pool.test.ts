import { execFile } from 'node:child_process';
import { promises as fs, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  INDEX_POOL_FORCED_MAX_WORKERS,
  INDEX_POOL_MAX_WORKERS,
  INDEX_POOL_MIN_NOTES,
  MAX_BATCH,
} from '../../src/storage/limits.ts';
import { LocalFSAdapter, type ReadSpec } from '../../src/storage/local-fs.ts';
import { FrontmatterIndex, type IndexChange } from '../../src/vault/frontmatter-index.ts';
import {
  type ChunkRequest,
  defaultPoolSize,
  type IndexWorkerPlan,
  indexWorkersFromEnv,
  type StartWorker,
  startIndexPool,
  startRealWorker,
  type WorkerEvents,
  type WorkerMessage,
  workerPlanFor,
} from '../../src/vault/index-pool.ts';
import { createLocalRuntime } from '../../src/vault/runtime.ts';

let root: string;
let outside: string;
let vault: LocalFSAdapter;

/** Enough notes that a note well past the dispatch window (2 × size chunks) exists. */
const NOTES = 300;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-pool-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-pool-outside-'));
  vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
  await fs.mkdir(path.join(root, 'notes'));
  await fs.mkdir(path.join(root, 'odd'));
  for (let i = 0; i < NOTES; i += 1) {
    await fs.writeFile(
      path.join(root, 'notes', `n${String(i).padStart(3, '0')}.md`),
      `---\ntitle: note number ${i} with a title long enough to be sliced\nn: ${i}\ntags: [t${i % 7}]\n---\n` +
        `# Heading ${i}\n\nLinks to [[n${(i + 1) % NOTES}]] and [[projects/alpha#Part|alias]]. #inline ^block${i}\n`,
    );
  }
  await fs.writeFile(
    path.join(root, 'odd', 'proto.md'),
    '---\n__proto__:\n  polluted: true\ntitle: proto\n---\nbody [[n001]]\n',
  );
  await fs.writeFile(
    path.join(root, 'odd', 'numbers.md'),
    '---\nnan: .nan\ninf: .inf\nninf: -.inf\nzero: -0\nnothing: ~\n---\nnumbers\n',
  );
  await fs.writeFile(
    path.join(root, 'odd', 'date.md'),
    // a markdown link beside the wiki ones; tags both listed and inline, one of them long
    '---\nday: 2026-01-02\nwhen: 2026-01-02T10:00:00Z\ntags: [short, a-rather-long-tag-name]\n---\n' +
      '# A day\n\nSee [alpha](projects/alpha.md) and [[n002]]. #short #inline-only\n',
  );
  await fs.writeFile(path.join(root, 'odd', 'broken.md'), '---\ntitle: [unclosed\n---\nbody\n');
  await fs.writeFile(path.join(root, 'odd', 'latin1.md'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  await fs.writeFile(path.join(root, 'odd', 'picture.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

/** The markdown paths a fill reads, in the order it reads them. */
async function readOrder(): Promise<string[]> {
  const files = await vault.list('', { depth: Number.POSITIVE_INFINITY, includeDirs: false });
  return files.map((f) => f.path).filter((p) => p.endsWith('.md'));
}

interface Recorded {
  index: FrontmatterIndex;
  changes: IndexChange[];
  progress: { done: number; total: number }[];
  result: Awaited<ReturnType<FrontmatterIndex['fill']>>;
}

async function recordFill(
  plan: IndexWorkerPlan | undefined,
  opts: {
    adapter?: LocalFSAdapter;
    onProgress?: (p: { done: number; total: number }) => void;
    shouldStop?: () => boolean;
  } = {},
): Promise<Recorded> {
  const index = FrontmatterIndex.empty();
  const changes: IndexChange[] = [];
  index.subscribe((c) => changes.push({ notes: [...c.notes], assets: [...c.assets] }));
  const progress: { done: number; total: number }[] = [];
  const result = await index.fill(
    opts.adapter ?? vault,
    (p) => {
      progress.push({ ...p });
      opts.onProgress?.(p);
    },
    opts.shouldStop,
    undefined,
    plan,
  );
  return { index, changes, progress, result };
}

/** Everything a fill leaves behind that a caller can observe. */
function observed(r: Recorded) {
  const { workers: _workers, ...result } = r.result;
  return {
    entriesJson: JSON.stringify(r.index.all()),
    changes: r.changes,
    progress: r.progress,
    version: r.index.version,
    byteSize: r.index.byteSize(),
    size: r.index.size(),
    unreadable: [...r.index.unreadableReasons()],
    assets: [...r.index.assets()],
    result,
  };
}

function expectSameFill(pooled: Recorded, inThread: Recorded): void {
  expect(observed(pooled)).toEqual(observed(inThread));
  expect(pooled.index.all()).toEqual(inThread.index.all());
}

/**
 * Fake workers that answer from this thread, through the same adapter and derivation a real one
 * uses, with a structured clone in between as `postMessage` makes. `hold` buffers requests and
 * answers every buffered one, highest id first, once a turn passes with no new request.
 */
function fakeWorkers(
  spec: ReadSpec,
  behaviour: {
    hold?: boolean;
    ready?: 'ready' | 'init-failed' | 'never';
    /** Called with each request; return 'die' or 'error' to fail that chunk that way, or
     *  'bad-missing' / 'bad-failed' to answer it with that field not an array. */
    onChunk?: (
      request: ChunkRequest,
      seen: number,
    ) => 'die' | 'error' | 'bad-missing' | 'bad-failed' | undefined;
  } = {},
): {
  startWorker: StartWorker;
  started: number;
  terminated: number;
  answered: number[];
  requested: number[];
} {
  const adapter = LocalFSAdapter.forReading(spec);
  const held: { request: ChunkRequest; events: WorkerEvents }[] = [];
  let flushScheduled = false;
  const state = {
    started: 0,
    terminated: 0,
    answered: [] as number[],
    requested: [] as number[],
    startWorker: ((_file, _spec, events) => {
      state.started += 1;
      let alive = true;
      setImmediate(() => {
        if (!alive) return;
        if (behaviour.ready === 'init-failed') events.message({ type: 'init-failed' });
        else if (behaviour.ready !== 'never') events.message({ type: 'ready' });
      });
      const answer = async (request: ChunkRequest, to: WorkerEvents): Promise<void> => {
        const { notes, missing, failed } = await adapter.batchRead(request.paths);
        const entries = notes.map((n) => FrontmatterIndex.entryOf(n));
        if (!alive) return;
        state.answered.push(request.id);
        to.message(structuredClone({ type: 'result', id: request.id, entries, missing, failed }));
      };
      const flush = async (): Promise<void> => {
        flushScheduled = false;
        const batch = held.splice(0).sort((a, b) => b.request.id - a.request.id);
        for (const { request, events: to } of batch) await answer(request, to);
      };
      return {
        post(request: ChunkRequest) {
          state.requested.push(request.id);
          const verdict = behaviour.onChunk?.(request, state.requested.length);
          if (verdict === 'die') {
            setImmediate(() => {
              if (alive) events.failure();
            });
            return;
          }
          if (verdict === 'error') {
            setImmediate(() => {
              if (alive) events.message({ type: 'error', id: request.id });
            });
            return;
          }
          if (verdict === 'bad-missing' || verdict === 'bad-failed') {
            setImmediate(() => {
              if (!alive) return;
              const field = verdict === 'bad-missing' ? 'missing' : 'failed';
              const malformed = {
                type: 'result',
                id: request.id,
                entries: [],
                missing: [],
                failed: [],
              };
              events.message({ ...malformed, [field]: 'not an array' } as unknown as WorkerMessage);
            });
            return;
          }
          if (behaviour.hold) {
            held.push({ request, events });
            if (!flushScheduled) {
              flushScheduled = true;
              setTimeout(() => void flush(), 5);
            }
          } else {
            void answer(request, events);
          }
        },
        async terminate() {
          if (alive) state.terminated += 1;
          alive = false;
        },
      };
    }) as StartWorker,
  };
  return state;
}

function specOf(adapter: LocalFSAdapter): ReadSpec {
  const spec = adapter.readSpec();
  if (!spec) throw new Error('expected a read spec');
  return spec;
}

describe('a pooled fill', () => {
  it('a pooled fill equals an in-thread fill', async () => {
    const order = await readOrder();
    // well past the 2 × size chunks a pool of 2 may read ahead of the one it applies
    const doomed = order[10 * MAX_BATCH + 3] as string;
    const doomedContent = await fs.readFile(path.join(root, doomed));
    const deleteAfterFirstChunk = (p: { done: number }): void => {
      if (p.done > 0) rmSync(path.join(root, doomed), { force: true });
    };

    const inThread = await recordFill(undefined, { onProgress: deleteAfterFirstChunk });
    await fs.writeFile(path.join(root, doomed), doomedContent);
    const pooled = await recordFill(
      { size: 2, minNotes: 0 },
      { onProgress: deleteAfterFirstChunk },
    );

    expect(pooled.result.workers).toEqual({ used: 2, fellBack: false });
    expect(inThread.result.workers).toBeUndefined();
    expectSameFill(pooled, inThread);
    // the fixtures did what they are for
    expect(inThread.index.get(doomed)).toBeUndefined();
    expect(inThread.index.unreadableReasons().get('odd/latin1.md')).toBe(
      'odd/latin1.md is not valid UTF-8 text.',
    );
    const proto = pooled.index.get('odd/proto.md')?.frontmatter as Record<string, unknown>;
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
    expect(Object.hasOwn(proto, '__proto__')).toBe(true);
    expect(Number.isNaN(pooled.index.get('odd/numbers.md')?.frontmatter.nan)).toBe(true);
    expect(Object.is(pooled.index.get('odd/numbers.md')?.frontmatter.zero, -0)).toBe(
      Object.is(inThread.index.get('odd/numbers.md')?.frontmatter.zero, -0),
    );
    expect(pooled.index.get('odd/broken.md')?.hasFrontmatter).toBe(false);
    const day = pooled.index.get('odd/date.md');
    expect(day?.links.map((l) => l.kind)).toEqual(['md', 'wiki']);
    expect(day?.tags).toEqual(['short', 'a-rather-long-tag-name', 'inline-only']);
  });

  it('chunks are applied in listing order when they finish in reverse', async () => {
    const fake = fakeWorkers(specOf(vault), { hold: true });
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: { startWorker: fake.startWorker },
    });
    expect(pooled.result.workers).toEqual({ used: 2, fellBack: false });
    expectSameFill(pooled, inThread);
    // the fake really did answer out of order: at least one chunk came back before an earlier one
    expect(fake.answered.some((id, i) => i > 0 && id < (fake.answered[i - 1] as number))).toBe(
      true,
    );
    expect(fake.terminated).toBe(2);
  });

  it('never reads more than 2 × size chunks ahead of the one it applies', async () => {
    const fake = fakeWorkers(specOf(vault), { hold: true });
    let applied = 0;
    let worst = 0;
    await recordFill(
      { size: 2, minNotes: 0, deps: { startWorker: fake.startWorker } },
      {
        onProgress: (p) => {
          applied = Math.ceil(p.done / MAX_BATCH);
          worst = Math.max(worst, fake.requested.length - applied);
        },
      },
    );
    expect(worst).toBeGreaterThan(1);
    expect(worst).toBeLessThanOrEqual(2 * 2 + 1);
  });
});

describe('a pool that cannot do its work falls back to reading in this thread', () => {
  it('falls back when the worker file is missing', async () => {
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: { workerFile: new URL('./no-such-index-worker.ts', import.meta.url) },
    });
    expect(pooled.result.workers).toEqual({ used: 0, fellBack: true });
    expectSameFill(pooled, inThread);
  });

  it('falls back when a worker fails to start', async () => {
    const fake = fakeWorkers(specOf(vault), { ready: 'init-failed' });
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: { startWorker: fake.startWorker },
    });
    expect(pooled.result.workers).toEqual({ used: 2, fellBack: true });
    expectSameFill(pooled, inThread);
    expect(fake.terminated).toBe(2);
  });

  it('falls back when new Worker() throws', async () => {
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: {
        startWorker: () => {
          throw new Error('no threads here');
        },
      },
    });
    expect(pooled.result.workers?.fellBack).toBe(true);
    expectSameFill(pooled, inThread);
  });

  it('falls back when a worker is not ready in time', async () => {
    const fake = fakeWorkers(specOf(vault), { ready: 'never' });
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: { startWorker: fake.startWorker, readyTimeoutMs: 30 },
    });
    expect(pooled.result.workers).toEqual({ used: 2, fellBack: true });
    expectSameFill(pooled, inThread);
    expect(fake.terminated).toBe(2);
  });

  it('falls back when a worker dies on the second chunk', async () => {
    const fake = fakeWorkers(specOf(vault), {
      onChunk: (_request, seen) => (seen === 2 ? 'die' : undefined),
    });
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: { startWorker: fake.startWorker },
    });
    expect(pooled.result.workers).toEqual({ used: 2, fellBack: true });
    expectSameFill(pooled, inThread);
    expect(fake.terminated).toBe(2);
  });

  it('falls back when a chunk answers error', async () => {
    const fake = fakeWorkers(specOf(vault), {
      onChunk: (_request, seen) => (seen === 3 ? 'error' : undefined),
    });
    const inThread = await recordFill(undefined);
    const pooled = await recordFill({
      size: 2,
      minNotes: 0,
      deps: { startWorker: fake.startWorker },
    });
    expect(pooled.result.workers).toEqual({ used: 2, fellBack: true });
    expectSameFill(pooled, inThread);
  });

  it.each(['bad-missing', 'bad-failed'] as const)(
    'falls back when a result is malformed (%s)',
    async (verdict) => {
      const fake = fakeWorkers(specOf(vault), {
        onChunk: (_request, seen) => (seen === 2 ? verdict : undefined),
      });
      const inThread = await recordFill(undefined);
      const pooled = await recordFill({
        size: 2,
        minNotes: 0,
        deps: { startWorker: fake.startWorker },
      });
      expect(pooled.result.workers).toEqual({ used: 2, fellBack: true });
      expectSameFill(pooled, inThread);
      expect(fake.terminated).toBe(2);
    },
  );

  it('an error the in-thread read throws still surfaces after a fallback', async () => {
    const fake = fakeWorkers(specOf(vault), { ready: 'init-failed' });
    const failing = LocalFSAdapter.forReading(specOf(vault));
    const boom = new Error('not a VaultError');
    // the same adapter class, so readSpec() still answers: only its batchRead is broken
    failing.batchRead = async () => {
      throw boom;
    };
    await expect(
      FrontmatterIndex.empty().fill(failing, undefined, undefined, undefined, {
        size: 2,
        minNotes: 0,
        deps: { startWorker: fake.startWorker },
      }),
    ).rejects.toBe(boom);
    expect(fake.terminated).toBe(2);
  });
});

describe('stopping', () => {
  it('stopping terminates the workers', async () => {
    const fake = fakeWorkers(specOf(vault));
    let stop = false;
    const stopped = await recordFill(
      { size: 2, minNotes: 0, deps: { startWorker: fake.startWorker } },
      {
        onProgress: (p) => {
          if (p.done > 0) stop = true;
        },
        shouldStop: () => stop,
      },
    );
    expect(stopped.result.stopped).toBe(true);
    expect(stopped.index.size()).toBe(MAX_BATCH);
    expect(fake.started).toBe(2);
    expect(fake.terminated).toBe(2);
    const requestedAtStop = fake.requested.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.requested.length).toBe(requestedAtStop);
  });

  it('stopping with real workers ends the fill and leaves no worker running', async () => {
    // real workers, each terminate() counted on its way to the real one
    let started = 0;
    let terminated = 0;
    const counting: StartWorker = (file, spec, events) => {
      const handle = startRealWorker(file, spec, events);
      started += 1;
      return {
        post: (request) => handle.post(request),
        terminate: async () => {
          terminated += 1;
          await handle.terminate();
        },
      };
    };
    let stop = false;
    const stopped = await recordFill(
      { size: 2, minNotes: 0, deps: { startWorker: counting } },
      {
        onProgress: (p) => {
          if (p.done > 0) stop = true;
        },
        shouldStop: () => stop,
      },
    );
    expect(stopped.result).toMatchObject({ stopped: true, workers: { used: 2, fellBack: false } });
    expect(started).toBe(2);
    expect(terminated).toBe(started);
  });
});

describe('when there is no pool', () => {
  it('no pool with createAdapter, with an injected seam, below the threshold', async () => {
    // createAdapter: the runtime starts no pool, whatever the option says
    const withFactory = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexWorkers: { size: 2, minNotes: 0 },
      createAdapter: LocalFSAdapter.create.bind(LocalFSAdapter),
    });
    try {
      expect(withFactory.indexWorkerStats()).toBeUndefined();
    } finally {
      await withFactory.close();
    }
    // the control: the same option without createAdapter starts one
    const plain = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexWorkers: { size: 2, minNotes: 0 },
    });
    try {
      expect(plain.indexWorkerStats()).toEqual({ used: 2, fellBack: false });
    } finally {
      await plain.close();
    }

    // an injected seam: the adapter has no read spec, so fill reads in this thread
    const seamed = await LocalFSAdapter.create(root, {
      ripgrepPath: null,
      identityOf: async () => null,
    });
    expect(seamed.readSpec()).toBeNull();
    expect(Object.create(vault).readSpec()).toBeNull();
    const seamedFill = await recordFill({ size: 2, minNotes: 0 }, { adapter: seamed });
    expect(seamedFill.result.workers).toBeUndefined();

    // below the threshold: fewer notes to read than minNotes
    const small = await recordFill({ size: 2, minNotes: 10_000 });
    expect(small.result.workers).toBeUndefined();
    // and the runtime's default threshold, on this small vault
    const byDefault = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
    });
    try {
      expect(INDEX_POOL_MIN_NOTES).toBeGreaterThan(NOTES + 5);
      expect(byDefault.indexWorkerStats()).toBeUndefined();
    } finally {
      await byDefault.close();
    }
    // and switched off
    const off = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0,
      indexWorkers: false,
    });
    try {
      expect(off.indexWorkerStats()).toBeUndefined();
    } finally {
      await off.close();
    }
  });

  it('a fill or build without a plan reads in this thread', async () => {
    const result = await FrontmatterIndex.empty().fill(vault);
    expect(result.workers).toBeUndefined();
  });
});

describe('a worker reads only what the adapter lets it read', () => {
  it('a reserved, hidden or linked path is refused by a worker exactly as in this thread', async () => {
    await fs.mkdir(path.join(root, '_brainstem'));
    await fs.writeFile(path.join(root, '_brainstem', 'secret.md'), 'reserved');
    await fs.mkdir(path.join(root, '.hidden'));
    await fs.writeFile(path.join(root, '.hidden', 'secret.md'), 'hidden');
    await fs.writeFile(path.join(outside, 'secret.md'), 'outside');
    // a junction needs no privilege on Windows; elsewhere the type is ignored
    await fs.symlink(outside, path.join(root, 'linked'), 'junction');
    const paths = [
      '_brainstem/secret.md',
      '.hidden/secret.md',
      'linked/secret.md',
      '../outside.md',
      'notes/n001.md',
    ];
    const expected = await vault.batchRead(paths);
    // the in-thread read refuses the first four and reads the last one
    expect(expected.failed).toHaveLength(4);
    expect(expected.notes.map((n) => n.path)).toEqual(['notes/n001.md']);
    const pool = startIndexPool({ size: 1, minNotes: 0 }, specOf(vault));
    if (!pool) throw new Error('expected a pool');
    try {
      const answer = await pool.run(0, paths);
      expect(answer).not.toBe('failed');
      if (answer === 'failed') return;
      expect(answer.failed).toEqual(expected.failed);
      expect(answer.missing).toEqual(expected.missing);
      expect(answer.entries).toEqual(expected.notes.map((n) => FrontmatterIndex.fromNote(n)));
      // nothing that names a place outside the vault
      // as given and as the realpath (macOS: /private/var/…), raw and JSON-escaped (Windows: \\)
      const text = JSON.stringify(answer);
      for (const place of [outside, root, specOf(vault).root, await fs.realpath(outside)]) {
        expect(text).not.toContain(place);
        expect(text).not.toContain(JSON.stringify(place).slice(1, -1));
      }
    } finally {
      await pool.close();
    }
  });
});

describe('the parent process', () => {
  it('works when the parent was started with --input-type=module', async () => {
    const url = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href);
    const script = `
      import { LocalFSAdapter } from ${url('src/storage/local-fs.ts')};
      import { FrontmatterIndex } from ${url('src/vault/frontmatter-index.ts')};
      const adapter = await LocalFSAdapter.create(process.argv[1], { ripgrepPath: null });
      const index = FrontmatterIndex.empty();
      const result = await index.fill(adapter, undefined, undefined, undefined, { size: 2, minNotes: 0 });
      console.log(JSON.stringify({ workers: result.workers, size: index.size() }));
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '-e', script, root],
      { timeout: 30_000 },
    );
    const out = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
      workers?: { used: number; fellBack: boolean };
      size: number;
    };
    expect(out.workers).toEqual({ used: 2, fellBack: false });
    expect(out.size).toBe(NOTES + 4); // latin1.md is unreadable
  }, 30_000);
});

describe('VAULT_INDEX_WORKERS', () => {
  it('auto, blank or unset is the default; 0 is off; N is exactly N workers from the first note', () => {
    expect(indexWorkersFromEnv(undefined)).toEqual({ option: undefined });
    expect(indexWorkersFromEnv('')).toEqual({ option: undefined });
    expect(indexWorkersFromEnv(' auto ')).toEqual({ option: undefined });
    expect(indexWorkersFromEnv('AUTO')).toEqual({ option: undefined });
    expect(indexWorkersFromEnv('0')).toEqual({ option: false });
    expect(indexWorkersFromEnv('3')).toEqual({ option: { size: 3, minNotes: 0 } });
  });

  it('a forced count above INDEX_POOL_FORCED_MAX_WORKERS is that ceiling, with a warning', () => {
    expect(INDEX_POOL_FORCED_MAX_WORKERS).toBe(16);
    expect(indexWorkersFromEnv('16')).toEqual({ option: { size: 16, minNotes: 0 } });
    const read = indexWorkersFromEnv('40');
    expect(read.option).toEqual({ size: 16, minNotes: 0 });
    expect(read.warning).toMatch(/^VAULT_INDEX_WORKERS /);
    expect(read.warning).toContain('40');
    expect(read.warning).toContain('16');
    expect(read.warning).toContain('lowered');
    expect(read.kind).toBe('lowered');
  });

  it('the runtime option is clamped the same way', () => {
    expect(workerPlanFor({ size: 40 })).toEqual({ size: 16, minNotes: INDEX_POOL_MIN_NOTES });
    expect(workerPlanFor({ size: 3, minNotes: 0 })).toEqual({ size: 3, minNotes: 0 });
    expect(workerPlanFor(false)).toBeUndefined();
    expect(workerPlanFor({ size: 0 })).toBeUndefined();
  });

  it('anything else is the default, with a warning that names the value', () => {
    for (const raw of ['two', '-1', '1.5', '2x']) {
      const read = indexWorkersFromEnv(raw);
      expect(read.option).toBeUndefined();
      expect(read.warning).toContain(`"${raw}"`);
      expect(read.warning).toMatch(/^VAULT_INDEX_WORKERS /);
      expect(read.kind).toBe('ignored');
    }
  });

  it('the default size leaves one core to the main thread and stays at most INDEX_POOL_MAX_WORKERS', () => {
    expect(defaultPoolSize(1)).toBe(0);
    expect(defaultPoolSize(2)).toBe(1);
    expect(defaultPoolSize(4)).toBe(3);
    expect(defaultPoolSize(64)).toBe(INDEX_POOL_MAX_WORKERS);
  });
});
