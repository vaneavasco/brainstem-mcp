/**
 * Worker threads for the CPU work of a cold index fill: YAML, links, headings.
 * `FrontmatterIndex.fill` hands the pool chunks of note paths, in listing order, and applies what
 * comes back in that same order, so the index it builds is the one an in-thread fill builds. Each
 * worker reads its notes through its own `LocalFSAdapter.forReading`
 * (`src/vault/index-worker.ts`), which applies every path check the main thread's adapter does.
 *
 * Any problem with a worker (its file is not there, it cannot start, is not ready in time, dies,
 * or answers a chunk with `error`) fails the whole pool at once: every worker is terminated and
 * every chunk not yet answered answers `'failed'`, which the fill then reads in its own thread.
 * A pool never fails a fill.
 */
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  INDEX_POOL_FORCED_MAX_WORKERS,
  INDEX_POOL_MAX_WORKERS,
  INDEX_POOL_MIN_NOTES,
  INDEX_WORKER_START_MS,
} from '../storage/limits.ts';
import type { ReadSpec } from '../storage/local-fs.ts';
import type { IndexEntry } from './frontmatter-index.ts';

/** What a worker found for one chunk: `batchRead`'s outcome, notes already turned into entries. */
export interface ChunkResult {
  entries: IndexEntry[];
  missing: string[];
  failed: { path: string; error: string }[];
}

/** The one request a worker answers. */
export interface ChunkRequest {
  type: 'chunk';
  id: number;
  paths: string[];
}

/** Everything a worker says. No message carries an absolute path or a raw error text: `failed`
 *  holds the vault-relative messages `batchRead` gives, and the others carry no text at all. */
export type WorkerMessage =
  | { type: 'ready' }
  | { type: 'init-failed' }
  | ({ type: 'result'; id: number } & ChunkResult)
  | { type: 'error'; id: number };

/** What the pool hears from a worker: a message, or that the worker is gone (an error, an exit,
 *  a message that could not be read). */
export interface WorkerEvents {
  message(message: WorkerMessage): void;
  failure(): void;
}

/** The part of a worker the pool uses. */
export interface WorkerHandle {
  post(request: ChunkRequest): void;
  terminate(): Promise<void>;
}

export type StartWorker = (file: URL, spec: ReadSpec, events: WorkerEvents) => WorkerHandle;

/** Seams for tests; the defaults are the real ones. */
export interface IndexPoolDeps {
  /** The worker's entry file. Default: `index-worker` beside this module, with its extension. */
  workerFile?: URL;
  /** Starts one worker. Default: `new Worker(file, { workerData: spec, execArgv: [] })`. */
  startWorker?: StartWorker;
  /** How long every worker has to say it is ready. Default: `INDEX_WORKER_START_MS`. */
  readyTimeoutMs?: number;
}

/** How a fill may use workers: how many, and from how many notes to read on. */
export interface IndexWorkerPlan {
  size: number;
  minNotes: number;
  /** For tests: how the pool is made (see `IndexPoolDeps`). */
  deps?: IndexPoolDeps;
}

/** `brainstem_ping`'s `index.workers`: how many workers the fill started, and whether it read
 *  notes in its own thread because they could not. */
export interface IndexWorkerStats {
  used: number;
  fellBack: boolean;
}

/** The runtime option: `false` is off; otherwise the size (default `defaultPoolSize()`) and the
 *  fewest notes to read for a pool to start (default `INDEX_POOL_MIN_NOTES`). */
export type IndexWorkersOption = false | { size?: number; minNotes?: number };

export interface IndexPool {
  /** Workers started. */
  readonly size: number;
  /** True from the first worker problem on; every later `run` answers `'failed'` at once. */
  readonly failed: boolean;
  /** Never rejects: `'failed'` means read this chunk in your own thread. */
  run(id: number, paths: string[]): Promise<ChunkResult | 'failed'>;
  /** Terminates every worker; a chunk still unanswered answers `'failed'`. */
  close(): Promise<void>;
}

/** One core is left to the main thread, which applies what the workers send. */
export function defaultPoolSize(cores: number = availableParallelism()): number {
  return Math.max(0, Math.min(INDEX_POOL_MAX_WORKERS, cores - 1));
}

/** The plan a runtime gives its fill, from its option; undefined when there is to be no pool. A
 *  size above INDEX_POOL_FORCED_MAX_WORKERS is that ceiling. */
export function workerPlanFor(option: IndexWorkersOption | undefined): IndexWorkerPlan | undefined {
  if (option === false) return undefined;
  const size = Math.min(
    INDEX_POOL_FORCED_MAX_WORKERS,
    Math.floor(option?.size ?? defaultPoolSize()),
  );
  if (!(size >= 1)) return undefined;
  return { size, minNotes: option?.minNotes ?? INDEX_POOL_MIN_NOTES };
}

/** `VAULT_INDEX_WORKERS`, read leniently: unset, blank or `auto` is the default; `0` is off; a
 *  whole number N is N workers whatever the vault's size, at most INDEX_POOL_FORCED_MAX_WORKERS
 *  (a larger N is that, with a warning); anything else is the default, with a warning. A warning
 *  goes to the log and, on the stdio server, `brainstem_ping`'s `configWarnings`. */
export function indexWorkersFromEnv(raw: string | undefined): {
  option: IndexWorkersOption | undefined;
  warning?: string;
  /** With a warning: `lowered` (a count above the ceiling was used as the ceiling) or `ignored`. */
  kind?: 'lowered' | 'ignored';
} {
  const value = raw?.trim() ?? '';
  if (value === '' || value.toLowerCase() === 'auto') return { option: undefined };
  if (/^\d+$/.test(value)) {
    const size = Number(value);
    if (size === 0) return { option: false };
    if (size > INDEX_POOL_FORCED_MAX_WORKERS) {
      return {
        option: { size: INDEX_POOL_FORCED_MAX_WORKERS, minNotes: 0 },
        kind: 'lowered',
        warning: `VAULT_INDEX_WORKERS is at most ${INDEX_POOL_FORCED_MAX_WORKERS}; ${value} was lowered to ${INDEX_POOL_FORCED_MAX_WORKERS}`,
      };
    }
    return { option: { size, minNotes: 0 } };
  }
  return {
    option: undefined,
    kind: 'ignored',
    warning: `VAULT_INDEX_WORKERS must be auto, 0 (off) or a whole number of workers; "${raw}" is not, so the default is used`,
  };
}

/** `index-worker.ts` beside this module from source, `index-worker.js` beside the bundle. */
function workerFileBesideThisModule(): URL {
  return new URL(`./index-worker${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
}

/** The real `StartWorker` (the default of `IndexPoolDeps.startWorker`); exported so a test can
 *  wrap it and still run real workers. */
export const startRealWorker: StartWorker = (file, spec, events) => {
  // execArgv: [] — a parent started with `--input-type=module -e …` would otherwise hand those
  // flags to the worker, which then fails to load its file. stdout: true keeps the worker off the
  // process's stdout, which the stdio server keeps for the protocol; what it holds is dropped.
  const worker = new Worker(file, { workerData: spec, execArgv: [], stdout: true });
  worker.stdout.resume();
  worker.on('message', (message: WorkerMessage) => events.message(message));
  worker.on('messageerror', () => events.failure());
  // the error is not passed on: it may carry an absolute path
  worker.on('error', () => events.failure());
  worker.on('exit', () => events.failure());
  return {
    post: (request) => worker.postMessage(request),
    terminate: async () => {
      await worker.terminate();
    },
  };
};

interface Job {
  id: number;
  paths: string[];
  resolve: (answer: ChunkResult | 'failed') => void;
}

interface Slot {
  handle: WorkerHandle | null;
  ready: boolean;
  running: Map<number, Job>;
}

/** Starts `plan.size` workers that read through `forReading(spec)`. Null when the worker file is
 *  not there (or the size is below 1); the caller then reads in its own thread. */
export function startIndexPool(plan: IndexWorkerPlan, spec: ReadSpec): IndexPool | null {
  const deps = plan.deps ?? {};
  if (!(plan.size >= 1)) return null;
  const file = deps.workerFile ?? workerFileBesideThisModule();
  if (!existsSync(file)) return null;
  const startWorker = deps.startWorker ?? startRealWorker;

  const slots: Slot[] = [];
  const queue: Job[] = [];
  let failed = false;
  let closed = false;
  let stopping: Promise<void> = Promise.resolve();
  let readyTimer: ReturnType<typeof setTimeout> | undefined;

  const stopAll = (): Promise<void> => {
    clearTimeout(readyTimer);
    const terminations = slots.map((slot) => slot.handle?.terminate().catch(() => {}));
    for (const slot of slots) {
      for (const job of slot.running.values()) job.resolve('failed');
      slot.running.clear();
    }
    for (const job of queue.splice(0)) job.resolve('failed');
    return Promise.all(terminations).then(() => {});
  };

  const fail = (): void => {
    if (failed || closed) return;
    failed = true;
    stopping = stopAll();
  };

  /** Hands queued chunks to the ready worker with the fewest in hand. */
  const dispatch = (): void => {
    while (!failed && !closed && queue.length > 0) {
      let best: Slot | undefined;
      for (const slot of slots) {
        if (slot.ready && (best === undefined || slot.running.size < best.running.size)) {
          best = slot;
        }
      }
      if (best?.handle == null) return;
      const job = queue.shift() as Job;
      best.running.set(job.id, job);
      try {
        best.handle.post({ type: 'chunk', id: job.id, paths: job.paths });
      } catch {
        fail();
        return;
      }
    }
  };

  for (let i = 0; i < plan.size && !failed; i += 1) {
    const slot: Slot = { handle: null, ready: false, running: new Map() };
    const events: WorkerEvents = {
      message: (message) => {
        if (failed || closed) return;
        if (message?.type === 'ready') {
          slot.ready = true;
          if (slots.every((s) => s.ready)) clearTimeout(readyTimer);
          dispatch();
          return;
        }
        if (message?.type === 'result') {
          const job = slot.running.get(message.id);
          // an answer of the wrong shape is a worker problem like any other
          if (
            job === undefined ||
            !Array.isArray(message.entries) ||
            !Array.isArray(message.missing) ||
            !Array.isArray(message.failed)
          ) {
            fail();
            return;
          }
          slot.running.delete(message.id);
          job.resolve({
            entries: message.entries,
            missing: message.missing,
            failed: message.failed,
          });
          dispatch();
          return;
        }
        fail(); // 'init-failed', 'error', or anything this pool does not know
      },
      failure: () => fail(),
    };
    try {
      slot.handle = startWorker(file, spec, events);
      slots.push(slot);
    } catch {
      fail();
    }
  }
  if (!failed) {
    readyTimer = setTimeout(() => {
      if (!slots.every((s) => s.ready)) fail();
    }, deps.readyTimeoutMs ?? INDEX_WORKER_START_MS);
    readyTimer.unref();
  }

  return {
    get size() {
      return slots.length;
    },
    get failed() {
      return failed;
    },
    run(id, paths) {
      if (failed || closed) return Promise.resolve('failed');
      return new Promise((resolve) => {
        queue.push({ id, paths, resolve });
        dispatch();
      });
    },
    close() {
      if (!closed) {
        closed = true;
        if (!failed) stopping = stopAll();
      }
      return stopping;
    },
  };
}
