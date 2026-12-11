/**
 * The watcher's job chain and its reporting.
 *
 * Owns: whether the watcher is closed, the job chain (`run`: one job after another, after the
 * initial scan), the count of jobs and polling passes in flight, the waiters of `whenIdle()`, and
 * the two handlers it reports to. Every report goes through here, and nothing is reported once
 * the watcher is closed. A folder's failure records (`listing`, `reported`) are set only by the
 * methods below (`fail…`, and `distrustListing` where another report stands for the failure), so
 * each failure is reported once, when it starts; they are cleared where a listing, a pass or a
 * name's own read gets through (Listing, Retry, Poll; Flush for `reported.entries`).
 * May ask: whether the flush has anything pending, and to arm it after a job (`IdleSource`).
 * Never: reads the disk or decides anything about a folder.
 */
import { type Folder, listingFailed } from './folder-watch-state.ts';
import type { ChangeEvent, WatchStats } from './types.ts';

export type Mode = WatchStats['mode'];

/** The `code` of the error the watcher reports when a retry brought folders back: changes made
 *  while they were not watched may have been missed, and events mode cannot tell a changed file
 *  from a listing, so the caller should reconcile. */
export const WATCH_RESUMED_CODE = 'WATCH_RESUMED';

/** Reporting. Every method does nothing once the watcher is closed. */
export interface Outlet {
  emit(type: ChangeEvent['type'], rel: string): void;
  fail(error: unknown): void;
  /** One `WATCH_RESUMED_CODE` error: folders are watched or listed again after a gap. */
  resumed(): void;
  /** The listing of `folder`, or the confirmation after it, failed: unconfirmed from now until a
   *  listing of it is confirmed, reported when that starts. */
  failListing(folder: Folder, error: unknown): void;
  /** A polling pass or a retry tick threw for `folder`. */
  failPass(folder: Folder, error: unknown): void;
  /** The listing of `folder` is not trusted until one is confirmed, as with `failListing`, with
   *  no report of its own: a retry tick whose refresh threw has reported that (`failPass`). */
  distrustListing(folder: Folder): void;
  /** An `lstat` of the entry `name` in `folder` failed with an error other than gone. */
  failEntry(folder: Folder, name: string, error: unknown): void;
}

/** Jobs run one after another; `whenIdle()` and `close()` count them. */
export interface Chain {
  readonly closed: boolean;
  /** Runs `job` after every earlier job; a failing job goes to `fail` and never breaks the chain.
   *  `settled` runs once the job's turn is over, whether it ran, threw or was skipped. */
  run(job: () => Promise<void>, settled?: () => void): void;
}

/** What the flush tells the chain: whether it holds anything (`whenIdle()` waits for it), and
 *  arming it after a job (events that came during the job). */
export interface IdleSource {
  pending(): boolean;
  afterJob(): void;
}

export interface CoreOptions {
  onChange: (event: ChangeEvent) => void;
  onError?: (error: unknown) => void;
}

export class Core implements Outlet, Chain {
  readonly #onChange: (event: ChangeEvent) => void;
  readonly #onError: ((error: unknown) => void) | undefined;
  readonly #idle: IdleSource;
  readonly #idleWaiters: (() => void)[] = [];
  #ready: Promise<void> = Promise.resolve();
  #tail: Promise<void> = Promise.resolve();
  #active = 0;
  #closed = false;

  constructor(options: CoreOptions, idle: IdleSource) {
    this.#onChange = options.onChange;
    this.#onError = options.onError;
    this.#idle = idle;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get active(): number {
    return this.#active;
  }

  /** The chain's current end: settles when every job queued until now has run out. */
  drained(): Promise<void> {
    return this.#tail;
  }

  /** Runs the initial scan; every job waits for it. `then` runs once it is over. */
  start(scan: () => Promise<void>, then: () => void): Promise<void> {
    this.#active += 1;
    this.#ready = scan().finally(() => {
      this.#active -= 1;
      this.settle();
      then();
    });
    return this.#ready;
  }

  /** Counts `work` (a polling pass, which is not on the chain) until it is over; what it throws
   *  is reported. */
  track(work: () => Promise<void>, then: () => void): void {
    this.#active += 1;
    work()
      .catch((error) => this.fail(error))
      .finally(() => {
        this.#active -= 1;
        this.settle();
        then();
      });
  }

  run(job: () => Promise<void>, settled?: () => void): void {
    this.#active += 1;
    this.#tail = this.#tail
      .then(async () => {
        await this.#ready;
        if (!this.#closed) await job();
      })
      .catch((error) => this.fail(error))
      .finally(() => {
        settled?.();
        this.#active -= 1;
        this.#idle.afterJob();
        this.settle();
      });
  }

  whenIdle(): Promise<void> {
    if (!this.#busy()) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  /** Releases the waiters of `whenIdle()` once nothing is in flight, or the watcher is closed. */
  settle(): void {
    if (this.#busy() && !this.#closed) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  /** Sets `closed`; the caller stops the timers, closes the watches, then calls `settle`. */
  close(): void {
    this.#closed = true;
  }

  emit(type: ChangeEvent['type'], rel: string): void {
    if (this.#closed) return;
    try {
      this.#onChange({ type, path: rel });
    } catch (error) {
      // A throwing handler must never break the chain or reject anything; the owner of onChange
      // learns of it through onError (the runtime answers an error with a reconcile pass, the
      // right repair for an event it failed to apply).
      this.fail(error);
    }
  }

  fail(error: unknown): void {
    if (this.#closed) return;
    try {
      this.#onError?.(error);
    } catch {
      // nowhere left to report it
    }
  }

  resumed(): void {
    this.fail(
      Object.assign(
        new Error(
          'The watcher is watching again after a gap; changes made meanwhile may have been missed, so the caller should reconcile.',
        ),
        { code: WATCH_RESUMED_CODE },
      ),
    );
  }

  failListing(folder: Folder, error: unknown): void {
    const step = listingFailed(folder.listing);
    folder.listing = step.listing;
    if (step.report) this.fail(error);
  }

  distrustListing(folder: Folder): void {
    folder.listing = listingFailed(folder.listing).listing;
  }

  failPass(folder: Folder, error: unknown): void {
    if (folder.reported.pass) return;
    folder.reported.pass = true;
    this.fail(error);
  }

  failEntry(folder: Folder, name: string, error: unknown): void {
    if (folder.reported.entries.has(name)) return;
    folder.reported.entries.add(name);
    this.fail(error);
  }

  #busy(): boolean {
    return this.#active > 0 || this.#idle.pending();
  }
}
