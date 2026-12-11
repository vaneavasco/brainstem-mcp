/**
 * The vault watcher's public face: `FolderWatcher`, its options and constants, and the wiring of
 * the modules that do the work. Each module owns its own state and says in its header what it may
 * ask of the others:
 * - folder-watch-core.ts: the job chain, `whenIdle()`, `closed`, every report;
 * - folder-watch-tree.ts: the tracked folders; folder-watch-state.ts: a folder's record, its
 *   watch and listing states and their transitions (and the invariants);
 * - folder-watch-look.ts: the reads of folders and the check after each (`Sealed`, `Gate`), and
 *   folder identities;
 * - folder-watch-root.ts: the vault folder's rule (lost, found again, replaced, the vault path
 *   check);
 * - folder-watch-confirm.ts: what a folder turned out to be after a read;
 * - folder-watch-watches.ts: OS watches and their breaks; folder-watch-shared.ts: on Windows,
 *   the one recursive OS watch every folder's watch is a registration of; folder-watch-listing.ts:
 *   listings and bringing a folder in line; folder-watch-flush.ts: events and their flush;
 * - folder-watch-retry.ts: the retry tick and the vault path check's timer (events), the polling
 *   pass;
 * - folder-watch-testing.ts: the tests' read-only view (imported by this file only).
 */
import { Confirm } from './folder-watch-confirm.ts';
import { Core, type Mode } from './folder-watch-core.ts';
import { Flush } from './folder-watch-flush.ts';
import { Listing } from './folder-watch-listing.ts';
import { Gate, Identity, Reads } from './folder-watch-look.ts';
import { Poll, Retry } from './folder-watch-retry.ts';
import { type RetryArm, VaultRoot, WATCH_FIRST_RETRY_MS } from './folder-watch-root.ts';
import { osWatchDir } from './folder-watch-shared.ts';
import { countsAsFailed, type Folder } from './folder-watch-state.ts';
import { register, type WatcherTestView } from './folder-watch-testing.ts';
import { Tree } from './folder-watch-tree.ts';
import { type WatchDir, Watches } from './folder-watch-watches.ts';
import type { ChangeEvent, WatchStats } from './types.ts';

export { WATCH_RESUMED_CODE } from './folder-watch-core.ts';
export { isWatchIgnoredPath } from './folder-watch-helpers.ts';
export { WATCH_FIRST_RETRY_MS } from './folder-watch-root.ts';
export type { DirWatchHandle } from './folder-watch-state.ts';
export type { WatchDir } from './folder-watch-watches.ts';

export const WATCH_COALESCE_MS = 100;
export const POLL_STAT_CONCURRENCY = 32;
/** Events mode: how long the watcher waits before it tries again a folder that has no OS watch or
 *  whose last listing was not used, or a lost vault folder after its first retry (that one comes
 *  after `WATCH_FIRST_RETRY_MS`). The vault path check runs at the same period. */
export const WATCH_RETRY_MS = 30_000;
/** Events mode: a watch that failed (could not be opened, or broke) has to be found alive on this
 *  many consecutive retry ticks after it was opened again before its failure is over; until then
 *  every further break and reopen of it is silent. */
export const WATCH_SETTLE_TICKS = 10;
export interface FolderWatcherOptions {
  /** Absolute real path of the vault. */
  root: string;
  /** A number selects polling mode with that interval; null or undefined selects OS events. */
  pollMs?: number | null;
  /** A throwing handler is reported through `onError` (the thrown value itself) and never stops
   *  the rest of a batch from being delivered. */
  onChange: (event: ChangeEvent) => void;
  /** Receives every error the watcher meets. A throwing `onError` is swallowed: there is nowhere
   *  left to report it. */
  onError?: (error: unknown) => void;
  /** Test seam. Default (`osWatchDir`): on Windows a registration of one recursive OS watch on
   *  the vault folder (folder-watch-shared.ts); elsewhere
   *  fs.watch(absDir, { persistent: false, recursive: false }, listener). */
  watchDir?: WatchDir;
  /** Default WATCH_COALESCE_MS. */
  coalesceMs?: number;
  /** Events mode: delay of the retry timer, and the period of the vault path check. Default
   *  WATCH_RETRY_MS; a test seam. */
  retryMs?: number;
  /** Events mode: delay of the first retry after the vault folder is found lost (never more than
   *  `retryMs`). Default WATCH_FIRST_RETRY_MS; a test seam. */
  firstRetryMs?: number;
  /** Events mode: default WATCH_SETTLE_TICKS; a test seam. */
  settleTicks?: number;
}

/**
 * Watches a vault with one non-recursive OS watch per folder (or a timed scan in polling mode); on
 * Windows each folder's watch is a registration of one recursive OS watch on the vault folder
 * (folder-watch-shared.ts), so the watcher holds no handle below the vault folder.
 * It only ever lists folders and `lstat`s entries and never opens a file. It never walks into an
 * entry that is a link, and it confirms a folder with `lstat` after reading it and before using
 * what it read there (`Confirm.confirm`, which also says what that does not cover). New names enter
 * only from a folder listing, never from an event's file name. The vault path is held to one rule:
 * the first disk call that shows it is not a real directory (gone, a link or a file) marks the
 * vault folder lost, and nothing below it is read until a call shows a directory there again
 * (`VaultRoot`, folder-watch-root.ts; a polling pass starts with an `lstat` of it, a retry tick
 * while it is lost with `VaultRoot.retryLost`). One answer of gone is enough, even for an instant:
 * the vault folder is lost until the next retry (events mode: the first one a second later
 * (`firstRetryMs`), the ones after it every `retryMs` (30 seconds); polling: the next pass), with
 * one report and one resume. Another error (EACCES, EIO) does not lose it. In events mode the vault
 * path is also checked once per retry period whether or not anything is due (`VaultRoot.checkPath`:
 * one `lstat`, its identity compared with the recorded one), so a vault folder replaced with no
 * event on its watch (a drive mounted again over the folder an unmount left at the vault path:
 * inotify(7) sends no event for a mount) is found replaced within a period. A flush lists the
 * folder, except when all of its events since the last flush were of the `change` type and named
 * known entries: those names are `lstat`ed instead (folder-watch-flush.ts). A `rename` event is
 * always answered by a listing.
 *
 * Failure model (events mode; polling mode differs where it says so):
 *
 * | a folder is ...           | the vault root                     | any other folder           |
 * |---------------------------|------------------------------------|----------------------------|
 * | gone (ENOENT, ENOTDIR),   | lost (`VaultRoot.lost`): nothing   | dropped (`delete` for what |
 * | or a file or a link in    | or forgotten, every watch closed,  | was known, watches closed, |
 * | its place                 | every folder counts in `failed`;   | its `reported` state with  |
 * |                           | reported once (when it is found    | it), but only while the    |
 * |                           | lost); only a real directory at    | root is there as a real    |
 * |                           | the path ends it                   | directory (else: root      |
 * |                           |                                    | lost); events mode then    |
 * |                           |                                    | lists its parent again (it |
 * |                           |                                    | may be back): at once, if  |
 * |                           |                                    | it had a confirmed         |
 * |                           |                                    | listing; else its parent   |
 * |                           |                                    | remembers it (reported     |
 * |                           |                                    | once, `subsToRetry`) and   |
 * |                           |                                    | each retry tick lists the  |
 * |                           |                                    | parent again               |
 * | replaced (other dev:ino)  | every watch closed, the whole tree | dropped, then added again  |
 * |                           | retried at once                    | by its parent's listing    |
 * |                           |                                    | (during its first listing: |
 * |                           |                                    | as gone, above)            |
 * | unreadable, unconfirmable | unconfirmed (`listing` `unlistedFailed` or `stale`): what was |
 * |                           | read is not used, what is known is                            |
 * |                           | kept with its watch, counts in `failed`, reported once        |
 * |                           | (when the failure begins; a confirmed listing ends it, and    |
 * |                           | that is reported too, `WATCH_RESUMED`, by a tick, a flush or  |
 * |                           | a polling pass)                                               |
 * | not watchable, or its     | no live watch (`watchMissing`): still listed, counts in       |
 * |                           | `failed`, and compared by                                     |
 * | watch broke               | stamps like a folder in polling mode (`stamping`: recorded at |
 * |                           | its first listing, or when its watch breaks; every tick, the  |
 * |                           | one that opens the watch again included, reports an `update`  |
 * |                           | for a changed stamp; dropped once it is watched again and a   |
 * |                           | listing has compared them, a tick's or a flush's). So an      |
 * |                           | edit is reported within one retry period, except one made     |
 * |                           | between the watch's last delivered event and the moment the   |
 * |                           | job that handles its break has taken the stamps: that job     |
 * |                           | waits behind a running flush or tick, so the window lasts as  |
 * |                           | long as they take. Within an open episode nothing else        |
 * |                           | reports such an edit; the caller's timed reconcile covers it. |
 * |                           | One episode per failure (the watch state `down`/`back`, its   |
 * |                           | rules in folder-watch-state.ts): reported once, its resume    |
 * |                           | reported once (the first tick that finds the watch opened     |
 * |                           | again alive); further breaks are silent until the watch has   |
 * |                           | held for `settleTicks` ticks. A sub-folder added back under a |
 * |                           | remembered name starts inside the episode its name's report   |
 * |                           | opened: for `settleTicks` ticks after it returns a break of   |
 * |                           | its watch is not reported; its resume is                      |
 * | an entry in it: its       | reported once (the folder's `reported.entries`), its state    |
 * | `lstat` fails (not gone)  | left as it was; cleared when it is found, deleted or unlisted |
 * |                           | (found again with no stamp to compare: reported updated)      |
 * | brought in line: a pass   | reported once (`reported.pass`), cleared when a pass or tick  |
 * | or tick throws            | gets through, which reports its resume (a tick that throws    |
 * |                           | leaves the folder's listing unconfirmed, so it stays due)     |
 * | retried by                | the retry timer (`retryMs`; a lost vault folder's first look  |
 * |                           | after `firstRetryMs`) and its own next event; polling: the    |
 * |                           | next pass (a pass stops at a lost root, and starts with one   |
 * |                           | `lstat` of the vault path)                                    |
 *
 * What the watcher neither reports nor answers with an error waits for the caller's timed
 * reconcile; ADR 0009 lists those cases in one place ("When a change waits for the timed
 * reconcile", under Consequences).
 *
 * No watch is opened on a path whose `lstat` shows something other than a real directory, or
 * answers gone (for the vault path that `lstat` loses the vault folder; for any other folder the
 * listing that follows decides); when that `lstat` fails with another error the watch is opened
 * without an identity, and the confirmation after the folder's listing decides (`Watches.open`):
 * a transient error never loses the vault folder. A retry
 * tick that brings any folder back (a watch that held, a listing confirmed again, a lost root
 * found again) reports one `WATCH_RESUMED_CODE` error, and so does a flush batch in which a
 * folder whose listing had failed is listed and confirmed again (events mode: a watched folder's
 * listing does not show changed files, and events named while its listings failed are lost; the
 * caller's reconcile does). A polling pass that brings anything back (the lost vault folder found
 * again, a folder whose failed pass or listing was reported listed and confirmed again) reports
 * one too, at its end: polling compares stamps and reports what changed itself, and the report
 * tells the caller the failure it was told of is over.
 * Replacement (identity) is not checked in polling mode, nor on a disk whose folder identity is
 * not stable (`Identity.off`).
 */
export class FolderWatcher {
  readonly ready: Promise<void>;
  readonly #core: Core;
  readonly #tree: Tree;
  readonly #root: VaultRoot;
  readonly #flush: Flush;
  readonly #retry: Retry | null;
  readonly #poll: Poll | null;

  constructor(options: FolderWatcherOptions) {
    const mode: Mode = options.pollMs == null ? 'events' : 'polling';
    const events = mode === 'events';
    // Three parts are asked for before they exist (the flush, the vault root, the retry timer):
    // each such edge is a closure that runs only once construction is over, and throws if it
    // runs before (`wired`). Polling mode has no retry timer: that is `null`, not a missing part.
    let flush: Flush | undefined;
    let root: VaultRoot | undefined;
    let retry: Retry | null | undefined;
    const core = new Core(options, {
      pending: () => wired(flush, 'flush').pending(),
      afterJob: () => wired(flush, 'flush').afterJob(),
    });
    const tree = new Tree(options.root, events, core);
    const identity = new Identity(
      () => core.closed,
      () => tree.folders.values(),
    );
    const gate = new Gate({
      closed: () => core.closed,
      holds: (folder) => tree.holds(folder),
      blocks: (folder, scope) => wired(root, 'vault root').blocks(folder, scope),
    });
    const reads = new Reads(events, () => core.closed, POLL_STAT_CONCURRENCY);
    const later: RetryArm = {
      arm: () => wired(retry, 'retry timer')?.arm(),
      soon: (ms) => wired(retry, 'retry timer')?.soon(ms),
      tickNow: () => wired(retry, 'retry timer')?.tickNow(),
    };
    const enqueue = (folder: Folder, name: string | null, eventType: string) =>
      wired(flush, 'flush').enqueue(folder, name, eventType);
    const vault = new VaultRoot({
      path: options.root,
      events,
      firstRetryMs: options.firstRetryMs ?? WATCH_FIRST_RETRY_MS,
      chain: core,
      outlet: core,
      tree,
      identity,
      gate,
      retry: later,
    });
    root = vault;
    const confirm = new Confirm({
      mode,
      gate,
      reads,
      identity,
      tree,
      outlet: core,
      root: vault,
      retry: later,
      relist: (folder, name) => enqueue(folder, name, 'rename'),
    });
    const watches = new Watches({
      events,
      watchDir: options.watchDir ?? osWatchDir(options.root),
      chain: core,
      outlet: core,
      gate,
      reads,
      identity,
      root: vault,
      confirm,
      tree,
      retry: later,
      onEvent: enqueue,
    });
    const listing = new Listing({
      mode,
      chain: core,
      gate,
      reads,
      identity,
      tree,
      outlet: core,
      confirm,
      watches,
      root: vault,
    });
    flush = new Flush({
      coalesceMs: options.coalesceMs ?? WATCH_COALESCE_MS,
      chain: core,
      outlet: core,
      gate,
      reads,
      tree,
      confirm,
      listing,
      root: vault,
    });
    const settleTicks = options.settleTicks ?? WATCH_SETTLE_TICKS;
    retry = null;
    if (events) {
      retry = new Retry({
        retryMs: options.retryMs ?? WATCH_RETRY_MS,
        settleTicks,
        chain: core,
        outlet: core,
        gate,
        tree,
        root: vault,
        watches,
        listing,
      });
    }
    const poll =
      options.pollMs == null
        ? null
        : new Poll({
            pollMs: options.pollMs,
            core,
            outlet: core,
            gate,
            tree,
            root: vault,
            listing,
          });
    this.#core = core;
    this.#tree = tree;
    this.#root = vault;
    this.#flush = flush;
    this.#retry = retry;
    this.#poll = poll;
    const started = flush;
    this.ready = core.start(
      () => listing.scan(),
      () => {
        if (poll) poll.schedule();
        started.afterJob();
        retry?.pathCheckLater();
      },
    );
    register(
      this,
      testViewOf({ core, tree, identity, vault, flush: started, retry, poll }, mode, settleTicks),
    );
  }

  whenIdle(): Promise<void> {
    return this.#core.whenIdle();
  }

  /** `failed` counts folders without a live OS watch (events mode) or whose last listing failed
   *  or was not confirmed (both modes); all of them while the vault folder itself is lost. */
  stats(): WatchStats {
    let failed = 0;
    for (const folder of this.#tree.folders.values()) {
      if (this.#root.lost || countsAsFailed(folder)) failed += 1;
    }
    return {
      mode: this.#poll ? 'polling' : 'events',
      folders: this.#tree.folders.size,
      failed,
    };
  }

  close(): void {
    const core = this.#core;
    if (core.closed) return;
    core.close();
    this.#flush.stop();
    this.#poll?.stop();
    this.#retry?.stop();
    this.#tree.clear();
    core.settle();
  }
}

/** A part asked for through a closure: present once the constructor has built it. A call that
 *  comes earlier is a wiring mistake, and says so. */
function wired<T>(part: T | undefined, name: string): T {
  if (part === undefined)
    throw new Error(`FolderWatcher: the ${name} was asked for before it was built`);
  return part;
}

/** The test view of a watcher made of these parts (folder-watch-testing.ts). */
function testViewOf(
  parts: {
    core: Core;
    tree: Tree;
    identity: Identity;
    vault: VaultRoot;
    flush: Flush;
    retry: Retry | null;
    poll: Poll | null;
  },
  mode: Mode,
  settleTicks: number,
): WatcherTestView {
  const { core, tree, identity, vault, flush, retry, poll } = parts;
  return {
    get closed() {
      return core.closed;
    },
    mode,
    settleTicks,
    get rootLost() {
      return vault.lost;
    },
    get identityOff() {
      return identity.off;
    },
    get active() {
      return core.active;
    },
    get queued() {
      return flush.queued;
    },
    get flushArmed() {
      return flush.armed;
    },
    get flushing() {
      return flush.flushing;
    },
    get retryArmed() {
      return retry?.armed ?? false;
    },
    get retryDelay() {
      return retry?.delay ?? null;
    },
    get pollArmed() {
      return poll?.armed ?? false;
    },
    get pathCheckArmed() {
      return retry?.pathCheckArmed ?? false;
    },
    firePathCheck: () => retry?.firePathCheck(),
    folders: tree.folders,
    fireRetry: () => retry?.fire(),
    pass: () => (poll ? poll.pass() : Promise.reject(new Error('not polling'))),
    drained: () => core.drained(),
  };
}
