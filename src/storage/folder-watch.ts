import { type BigIntStats, promises as fs, watch as fsWatch, type Stats } from 'node:fs';
import path from 'node:path';
import {
  byRel,
  childRel,
  identityOf,
  isGone,
  isWatchIgnoredPath,
  type Kind,
  splitRel,
} from './folder-watch-helpers.ts';
import { Gate, type Probe, Reads, type Sealed, type Step, sealed } from './folder-watch-look.ts';
import {
  aliveTick,
  allClosed,
  breakAbandoned,
  breakHandled,
  countsAsFailed,
  type DirWatchHandle,
  due,
  type Folder,
  handleOf,
  inEpisode,
  listedOnce,
  listingConfirmed,
  listingFailed,
  newFolder,
  resumeReported,
  retriesSubs,
  unconfirmed,
  vaultFolderReplaced,
  watchBroke,
  watchFailed,
  watchMissing,
  watchOpened,
} from './folder-watch-state.ts';
import { register } from './folder-watch-testing.ts';
import type { ChangeEvent, WatchStats } from './types.ts';

export { isWatchIgnoredPath } from './folder-watch-helpers.ts';
export type { DirWatchHandle } from './folder-watch-state.ts';

export const WATCH_COALESCE_MS = 100;
export const POLL_STAT_CONCURRENCY = 32;
/** Events mode: how long the watcher waits before it tries again a folder that has no OS watch or
 *  whose last listing was not used, or a vault folder that is gone. */
export const WATCH_RETRY_MS = 30_000;
/** Events mode: a watch that failed (could not be opened, or broke) has to be found alive on this
 *  many consecutive retry ticks after it was opened again before its failure is over; until then
 *  every further break and reopen of it is silent. */
export const WATCH_SETTLE_TICKS = 10;
/** The `code` of the error the watcher reports when a retry brought folders back: changes made
 *  while they were not watched may have been missed, and events mode cannot tell a changed file
 *  from a listing, so the caller should reconcile. */
export const WATCH_RESUMED_CODE = 'WATCH_RESUMED';

export type WatchDir = (
  absDir: string,
  listener: (eventType: string, filename: string | null) => void,
) => DirWatchHandle;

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
  /** Test seam. Default: fs.watch(absDir, { persistent: false, recursive: false }, listener). */
  watchDir?: WatchDir;
  /** Default WATCH_COALESCE_MS. */
  coalesceMs?: number;
  /** Events mode: delay of the retry timer. Default WATCH_RETRY_MS; a test seam. */
  retryMs?: number;
  /** Events mode: default WATCH_SETTLE_TICKS; a test seam. */
  settleTicks?: number;
}

const defaultWatchDir: WatchDir = (absDir, listener) =>
  fsWatch(absDir, { persistent: false, recursive: false }, (eventType, filename) =>
    listener(eventType, filename === null ? null : String(filename)),
  );

/** A folder's listing and, for a stamped folder, its files' stamps, used only once confirmed. */
interface Survey {
  listing: Map<string, Kind>;
  /** null when the folder is not stamped (`stamping`); else a stamp per readable file, null for
   *  an unreadable one, no entry for a file that is gone or no longer a regular file. */
  stamps: Map<string, string | null> | null;
}

/** What the events of one folder since its last flush said: the names they gave (null: an event
 *  without one), and whether any was not of the `change` type (`rename`, or another), which only
 *  a listing can answer. */
interface Queued {
  names: Set<string | null>;
  rename: boolean;
}

/** What one due folder came to in a retry tick: brought back (it counts for the tick's one
 *  `WATCH_RESUMED` report), nothing to report, or the end of the tick (the vault folder is still
 *  not usable). */
type RetryOutcome = 'resumed' | 'quiet' | 'stop';

/** What `watchFolder` did: a watch opened; it could not be opened; no folder at that path (a
 *  sub-folder: the listing that follows decides); the vault path is no folder, so the vault
 *  folder is lost (nothing below it may be read); or nothing to do (polling mode, closed, already
 *  watched, or no longer to be looked at). */
type WatchOpening = 'opened' | 'failed' | 'absent' | 'lost' | 'skipped';

/** What `confirm` decided. `handled`: nothing read may be used, and what was found (a folder
 *  gone, a link or a file in its place, a lost or replaced folder) has been dealt with. */
type Confirmation = 'real' | 'handled' | 'unconfirmed';

/** What `compareIdentity` found at a folder's path. */
type Sameness = 'same' | 'replaced' | { gone: unknown };

/**
 * Watches a vault with one non-recursive OS watch per folder (or a timed scan in polling mode).
 * It only ever lists folders and `lstat`s entries and never opens a file. It never walks into an
 * entry that is a link, and it confirms a folder with `lstat` after reading it and before using
 * what it read there (`confirm`, which also says what that does not cover). New names enter only
 * from a folder listing, never from an event's file name. The vault path is held to one rule:
 * the first disk call that shows it is not a real directory (gone, a link or a file) marks the
 * vault folder lost, and nothing below it is read until a call shows a directory there again
 * (`watchFolder`, `confirm`, `vanished`; a polling pass starts with an `lstat` of it, a retry
 * tick while it is lost with `rootIsBack`). One answer of gone is enough, even for an instant:
 * the vault folder is lost until the next retry (events mode: up to `retryMs`, 30 s; polling: the
 * next pass), with one report and one resume. Another error (EACCES, EIO) does not lose it.
 * A flush lists the folder, except when
 * all of its events since the last flush were of the `change` type and named known entries: those
 * names are `lstat`ed instead (`flushFolder`). A `rename` event is always answered by a listing.
 *
 * Failure model (events mode; polling mode differs where it says so):
 *
 * | a folder is ...           | the vault root                     | any other folder           |
 * |---------------------------|------------------------------------|----------------------------|
 * | gone (ENOENT, ENOTDIR),   | lost (`rootLost`): nothing emitted | dropped (`delete` for what |
 * | or a file or a link in    | or forgotten, every watch closed,  | was known, watches closed, |
 * | its place                 | every folder counts in `failed`;   | its `reported` state with  |
 * |                           | reported once (when `rootLost` is  | it), but only while the    |
 * |                           | set); only a real directory at the | root is there as a real    |
 * |                           | path ends it                       | directory (else: root      |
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
 * |                           | that is reported too, `WATCH_RESUMED`, by a tick or a flush)  |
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
 * | brought in line: a pass   | reported once (`reported.pass`), cleared when a pass or tick  |
 * | or tick throws            | gets through                                                  |
 * | retried by                | the retry timer (`retryMs`) and its own next event; polling:  |
 * |                           | the next pass (a pass stops at a lost root, and starts with   |
 * |                           | one `lstat` of the vault path)                                |
 *
 * What the watcher neither reports nor answers with an error waits for the caller's timed
 * reconcile; ADR 0009 lists those cases in one place ("When a change waits for the timed
 * reconcile", under Consequences).
 *
 * No watch is opened on a path whose `lstat` shows something other than a real directory, or
 * answers gone (for the vault path that `lstat` loses the vault folder; for any other folder the
 * listing that follows decides); when that `lstat` fails with another error the watch is opened
 * without an identity, and the confirmation after the folder's listing decides (`watchFolder`):
 * a transient error never loses the vault folder. A retry
 * tick that brings any folder back (a watch that held, a listing confirmed again, a lost root
 * found again) reports one `WATCH_RESUMED_CODE` error, and so does a flush batch in which a
 * folder whose listing had failed is listed and confirmed again (events mode: a watched folder's
 * listing does not show changed files, and events named while its listings failed are lost; the
 * caller's reconcile does). Polling compares stamps and reports
 * what changed itself.
 * Replacement (identity) is not checked in polling mode, nor on a disk whose folder identity is
 * not stable (`identityOff`).
 */
export class FolderWatcher {
  readonly ready: Promise<void>;

  private readonly root: string;
  private readonly pollMs: number | null;
  private readonly onChange: (event: ChangeEvent) => void;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly watchDir: WatchDir;
  private readonly coalesceMs: number;
  private readonly retryMs: number;
  private readonly settleTicks: number;
  private readonly folders = new Map<string, Folder>();
  private readonly queue = new Map<string, Queued>();
  private readonly idleWaiters: (() => void)[] = [];
  private tail: Promise<void> = Promise.resolve();
  private active = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  /** A flush job is queued or running. The flush timer is not armed meanwhile: events queue up,
   *  and `run`'s end arms it again, so at most one flush job is ever on the chain, however long
   *  a listing takes. */
  private flushing = false;
  private pollTimer: NodeJS.Timeout | null = null;
  /** Events mode: armed while the root is lost or a folder is due (`due`: no live watch, an
   *  unconfirmed listing, or in an open watch-failure episode). Not counted by `whenIdle()`; a
   *  running tick is (it is a job on the chain). */
  private retryTimer: NodeJS.Timeout | null = null;
  /** True while the vault folder itself is gone: nothing is emitted or forgotten, every folder
   *  counts in `failed`, flushes are skipped; the retry timer (polling: the next pass) looks for
   *  it again. Reported once per loss. */
  private rootLost = false;
  /** Events mode: set when three `lstat`s of one folder in a row gave three different identities:
   *  the disk has no stable `dev:ino`, so identities are no longer recorded or compared, and
   *  nothing is reported. A replaced folder is then not noticed by the watcher at all (its events
   *  go to the old watch); the caller's timed reconcile repairs the index. */
  private identityOff = false;
  private closed = false;
  private readonly gate: Gate;
  private readonly reads: Reads;

  constructor(options: FolderWatcherOptions) {
    this.root = options.root;
    this.pollMs = options.pollMs ?? null;
    this.onChange = options.onChange;
    this.onError = options.onError;
    this.watchDir = options.watchDir ?? defaultWatchDir;
    this.coalesceMs = options.coalesceMs ?? WATCH_COALESCE_MS;
    this.retryMs = options.retryMs ?? WATCH_RETRY_MS;
    this.settleTicks = options.settleTicks ?? WATCH_SETTLE_TICKS;
    this.gate = new Gate({
      closed: () => this.closed,
      holds: (folder) => this.folders.get(folder.rel) === folder,
      blocks: (folder, scope) => this.rootLost && (scope === 'below' || folder.rel !== ''),
    });
    this.reads = new Reads(this.pollMs === null, () => this.closed);
    this.active += 1;
    this.ready = this.initialScan().finally(() => {
      this.active -= 1;
      this.settle();
      if (this.pollMs !== null) this.schedulePoll();
      else if (this.queue.size > 0) this.armFlush();
    });
    const self = this;
    register(this, {
      get closed() {
        return self.closed;
      },
      get mode() {
        return self.pollMs === null ? 'events' : 'polling';
      },
      settleTicks: this.settleTicks,
      get rootLost() {
        return self.rootLost;
      },
      get identityOff() {
        return self.identityOff;
      },
      get active() {
        return self.active;
      },
      get queued() {
        return [...self.queue.keys()];
      },
      get flushArmed() {
        return self.flushTimer !== null;
      },
      get flushing() {
        return self.flushing;
      },
      get retryArmed() {
        return self.retryTimer !== null;
      },
      get pollArmed() {
        return self.pollTimer !== null;
      },
      folders: this.folders,
      fireRetry: () => {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.onRetryTimer();
      },
      pass: () => this.pass(),
      drained: () => this.tail,
    });
  }

  whenIdle(): Promise<void> {
    if (!this.busy()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** `failed` counts folders without a live OS watch (events mode) or whose last listing failed
   *  or was not confirmed (both modes); all of them while the vault folder itself is gone. */
  stats(): WatchStats {
    let failed = 0;
    for (const folder of this.folders.values()) {
      if (this.rootLost || countsAsFailed(folder)) failed += 1;
    }
    return {
      mode: this.pollMs === null ? 'events' : 'polling',
      folders: this.folders.size,
      failed,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of [this.flushTimer, this.pollTimer, this.retryTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.flushTimer = null;
    this.pollTimer = null;
    this.retryTimer = null;
    for (const folder of this.folders.values()) closeQuietly(handleOf(folder.watch));
    this.folders.clear();
    this.queue.clear();
    this.settle();
  }

  // ---- bookkeeping ---------------------------------------------------------

  private busy(): boolean {
    return this.active > 0 || this.flushTimer !== null || this.queue.size > 0;
  }

  private settle(): void {
    if (this.busy() && !this.closed) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  /** Runs `job` after every earlier job; a failing job goes to onError and never breaks the chain.
   *  `settled` runs once the job's turn is over, whether it ran, threw or was skipped. */
  private run(job: () => Promise<void>, settled?: () => void): void {
    this.active += 1;
    this.tail = this.tail
      .then(async () => {
        await this.ready;
        if (!this.closed) await job();
      })
      .catch((error) => this.fail(error))
      .finally(() => {
        settled?.();
        this.active -= 1;
        if (this.pollMs === null && this.queue.size > 0) this.armFlush();
        this.settle();
      });
  }

  private emit(type: ChangeEvent['type'], rel: string): void {
    if (this.closed) return;
    try {
      this.onChange({ type, path: rel });
    } catch (error) {
      // A throwing handler must never break the chain or reject anything; the owner of onChange
      // learns of it through onError (the runtime answers an error with a reconcile pass, the
      // right repair for an event it failed to apply).
      this.fail(error);
    }
  }

  private fail(error: unknown): void {
    if (this.closed) return;
    try {
      this.onError?.(error);
    } catch {
      // nowhere left to report it
    }
  }

  // Each failure is reported when it starts, not on every pass while it lasts (`Reported`).

  /** The listing of `folder`, or the confirmation after it, failed: it is unconfirmed from
   *  now until a listing of it is confirmed, and that is reported when it starts. */
  private reportListingFailure(folder: Folder, error: unknown): void {
    const step = listingFailed(folder.listing);
    folder.listing = step.listing;
    if (step.report) this.fail(error);
  }

  /** A polling pass or a retry tick threw for `folder`. */
  private reportPassFailure(folder: Folder, error: unknown): void {
    if (folder.reported.pass) return;
    folder.reported.pass = true;
    this.fail(error);
  }

  /** An `lstat` of the entry `name` in `folder` failed with an error other than gone. */
  private reportEntryFailure(folder: Folder, name: string, error: unknown): void {
    if (folder.reported.entries.has(name)) return;
    folder.reported.entries.add(name);
    this.fail(error);
  }

  /** True while `folder` is the one tracked under its path and the watcher is open. */
  private live(folder: Folder): boolean {
    return !this.closed && this.folders.get(folder.rel) === folder;
  }

  private ignoredName(parentRel: string, name: string): boolean {
    return isWatchIgnoredPath(childRel(parentRel, name));
  }

  /** `lstat` of the vault path: `bigint` in events mode, so its identity can be read. */
  private lstatVault(): Promise<Stats | BigIntStats> {
    return this.pollMs === null ? fs.lstat(this.root, { bigint: true }) : fs.lstat(this.root);
  }

  /**
   * Events mode: does `fresh`, an identity just read at `folder.abs`, show that the folder there
   * is not the one recorded? A different identity is read twice more before anyone acts on it.
   * The two re-reads agree: that is the folder there now (`replaced` if it is not the recorded
   * one; it may have been replaced twice). All three differ: the disk gives no stable identity,
   * and identities are switched off for this watcher (`identityOff`), with nothing reported.
   * Otherwise nothing is decided now (`same`). A re-read that fails as gone, or finds a link or a
   * file there, says the folder is gone.
   */
  private async compareIdentity(folder: Folder, fresh: string | null): Promise<Sealed<Sameness>> {
    if (this.identityOff || folder.identity === null || fresh === null) return sealed('same');
    if (fresh === folder.identity) return sealed('same');
    const reread: (string | null)[] = [];
    for (let i = 0; i < 2; i++) {
      if (this.closed) return sealed('same'); // nothing more is read once the watcher is closed
      let st: BigIntStats;
      try {
        st = await fs.lstat(folder.abs, { bigint: true });
      } catch (error) {
        return sealed(isGone(error) ? { gone: error } : 'same');
      }
      // A link or a file there now: no folder at all, whatever its identity.
      if (!st.isDirectory()) return sealed({ gone: notAFolder() });
      reread.push(identityOf(st));
    }
    const [second, third] = reread;
    if (second === third) return sealed(second === folder.identity ? 'same' : 'replaced');
    if (fresh !== second && fresh !== third) {
      this.identityOff = true;
      for (const f of this.folders.values()) f.identity = null;
    }
    return sealed('same');
  }

  // ---- failure states --------------------------------------------------------

  /** A listing of `folder` failed: gone is decided by `vanished`; any other error leaves what is
   *  known and marks the folder unconfirmed, like a confirmation that fails. */
  private async listFailed(folder: Folder, error: unknown): Promise<void> {
    if (isGone(error)) await this.vanished(folder, error);
    else this.markUnconfirmed(folder, error);
  }

  /** What was read in `folder` is not used: it keeps its watch and what is known, counts in
   *  `failed`, the error is reported once, and the next listing of it tries again. */
  private markUnconfirmed(folder: Folder, error: unknown): void {
    this.reportListingFailure(folder, error);
    this.armRetry();
  }

  /**
   * `folder` is gone, or is no longer a real directory (a file or a link in its place). The root
   * is never dropped: it is lost. Any other folder is dropped only while the root is there as a
   * real directory, and the same one, since every folder below a vault folder that went away
   * answers gone too: one extra `lstat`, on a rare path. A root that cannot be examined (another
   * error) leaves the folder as it is, unconfirmed.
   */
  private async vanished(folder: Folder, error: unknown): Promise<void> {
    if (folder.rel === '') {
      this.loseRoot(error);
      return;
    }
    let st: Stats | BigIntStats;
    try {
      st = await this.lstatVault();
    } catch (rootError) {
      if (this.closed) return;
      if (isGone(rootError)) this.loseRoot(rootError);
      else if (this.live(folder)) this.markUnconfirmed(folder, rootError);
      return;
    }
    if (this.closed) return;
    if (!st.isDirectory()) {
      this.loseRoot(error);
      return;
    }
    const root = this.folders.get('');
    if (!root) return; // never: the vault folder is tracked while the watcher is open
    const sameness = this.gate.open(
      root,
      'tracked',
      await this.compareIdentity(root, identityOf(st)),
    );
    if (sameness.kind !== 'seen') return;
    if (sameness.value === 'replaced') {
      // Another vault folder: the whole tree is looked at again, this one included.
      this.replaced(root);
    } else if (sameness.value !== 'same') {
      this.loseRoot(sameness.value.gone);
    } else if (this.live(folder)) {
      this.removeSubtree(folder.rel);
      // It may be back already (a vault folder away for a moment): events mode has no pass that
      // would list its parent again. A folder that had a confirmed listing has its parent queued
      // at once, as for a replaced folder; one dropped during its own first listing is
      // remembered by its parent and tried again by the next retry tick, so this cannot cycle.
      if (this.pollMs !== null) return;
      if (listedOnce(folder.listing)) this.relistParent(folder.rel);
      else this.retryWithParent(folder.rel, error);
    }
  }

  /** The vault folder is gone: keep everything known, close every watch, report it once. */
  private loseRoot(error: unknown): void {
    if (this.closed) return;
    if (!this.rootLost) {
      this.rootLost = true;
      this.fail(error);
    }
    this.unwatchAll();
    this.armRetry();
  }

  /** Close every watch; in events mode every folder then counts as `failed`. Like a break of
   *  each (`allClosed`): an open episode stays open and what it counted starts again. */
  private unwatchAll(): void {
    for (const folder of this.folders.values()) {
      const handle = handleOf(folder.watch);
      folder.watch = allClosed(folder.watch);
      closeQuietly(handle);
    }
  }

  /** The folder at `folder.abs` is not the one its watch was opened on (events mode). A folder
   *  found replaced during its own first listing is not looked at again at once (`listedOnce`): a
   *  sub-folder waits for its parent's next event, the root for the retry timer. */
  private replaced(folder: Folder): void {
    if (folder.rel === '') {
      // Every watch below may be on the old tree as well: the whole tree is retried.
      this.unwatchAll();
      if (listedOnce(folder.listing)) {
        folder.listing = vaultFolderReplaced(folder.listing);
        this.run(() => this.retryTick());
      } else {
        this.armRetry();
      }
      return;
    }
    this.removeSubtree(folder.rel);
    if (listedOnce(folder.listing)) this.relistParent(folder.rel);
    else
      this.retryWithParent(
        folder.rel,
        Object.assign(new Error('A folder was replaced while it was listed for the first time.'), {
          code: 'EREPLACED',
        }),
      );
  }

  /** A sub-folder dropped during its own first listing: its parent remembers the name, reports
   *  it once, and is listed again by the next retry tick (`subsToRetry`). */
  private retryWithParent(rel: string, error: unknown): void {
    const [parentRel, name] = splitRel(rel);
    const parent = this.folders.get(parentRel);
    if (!parent || parent.subsToRetry.has(name)) return;
    parent.subsToRetry.add(name);
    this.fail(error);
    this.armRetry();
  }

  /** Queues a listing of the parent of `rel`, a folder just dropped: if a folder is there now,
   *  that listing adds it, with its own watch and `create`s. */
  private relistParent(rel: string): void {
    const [parentRel, name] = splitRel(rel);
    const parent = this.folders.get(parentRel);
    if (parent) this.onWatchEvent(parent, name, 'rename');
  }

  // ---- listing -------------------------------------------------------------

  /**
   * Confirms that `folder` is still the real directory it was, AFTER its contents were read and
   * BEFORE anything read there is recorded, emitted or reported. Every route that reads a
   * folder's contents comes through here: each listing (`survey`: the scan, a flush, a polling
   * pass, a retry), the per-name `lstat`s of a flush for known names, and a watch's `error`. A
   * folder's name came from its parent's listing, and both `readdir(folder)` and
   * `lstat(folder/name)` go through the folder if it was swapped for a link; an `lstat` of the
   * folder itself does not.
   * - `'real'`: what was read may be used.
   * - `'handled'`: what was read is thrown away, and what was found is dealt with: gone, or a
   *   link or a file in its place (see `vanished`: a folder is dropped, with a `delete` for what
   *   was known under it, watches closed, its failure record gone with it; the root is lost); in
   *   events mode, another folder than the one watched (`replaced`). Also when the folder is no
   *   longer tracked at all.
   * - `'unconfirmed'`: the `lstat` failed with another error. What was read is thrown away and
   *   nothing is deleted; the folder keeps its watch and what was known (a new folder: nothing),
   *   counts in `failed`, the error is reported once, and the retry timer (polling: the next
   *   pass) or its own next event tries again.
   * The vault root is confirmed the same way: a link or a file at the vault path means the vault
   * is not there (it is lost, kept and retried, never followed).
   * Not covered: a swap after this check, and a swap of an ANCESTOR (`lstat` follows links in the
   * middle of a path). Until that ancestor is next listed, and then dropped, what is read below it
   * is used, so paths below it can be reported. And three narrow windows of the same kind, all
   * of a vault folder that is away for a moment and back before the next check: a root that comes
   * back between a folder's "gone" and the `lstat` of the root that follows it (that folder is then
   * dropped, and the listing of its parent queued right after adds it again; polling: the next
   * pass); for a stamped folder (polling mode, and in events mode a folder without a watch),
   * files `lstat`ed while the root is away and the root back before this confirmation (each such
   * file gets a `delete`, and a `create` at the next pass or retry tick, up to `retryMs` later);
   * in events mode, the same for the names the all-known route of a flush `lstat`s.
   * Not covered either: a folder, or an ancestor (the vault folder included), swapped away and
   * back while it is listed. It takes two swaps (away and back) of the folder itself or of any
   * ancestor inside one listing and its confirmation: either both complete before this `lstat`,
   * which then sees the recorded identity, or this `lstat` sees another identity and both
   * re-reads the recorded one, which `compareIdentity` takes as the folder there now. The listing
   * of the folder in between is then used, with creates, updates and deletes for what differs,
   * until the folder's next listing (polling mode: the next pass; events mode: its next listing,
   * or the timed reconcile for the index); for the vault folder, a sub-folder not in the listing
   * in between is dropped and stays unwatched until the vault folder is next listed (the timed
   * reconcile repairs the index, not the watch). A swap away and back that completes before this
   * `lstat` cannot be seen with `readdir` plus `lstat` (Node gives no `fstat` of a folder being
   * listed), so it is not closed. When the folder in between is a real directory inside the
   * vault, that is a correctness limit. When it is a link, swapped in and out within that moment,
   * it is also a visibility one, limited to names and stamps: the names behind the link are taken
   * as entries of the folder and reported as events for that one listing, and their sizes and
   * times can be `lstat`ed (a stamped folder's listing, or the all-known route of a flush), only
   * ever compared; no content is read. Once the folder is back, a path built from those names
   * leads either to nothing or to the folder's own entry of that name, so the index, which reads
   * each through the adapter, finds nothing from behind the link (and the adapter refuses a link
   * out of the vault if one is there again when it reads).
   */
  private async confirm(folder: Folder): Promise<Sealed<Confirmation>> {
    const look = this.gate.open(folder, 'tracked', await this.reads.self(folder));
    if (look.kind === 'off') return sealed('handled');
    if (look.kind === 'failed') {
      if (!isGone(look.error)) {
        this.markUnconfirmed(folder, look.error);
        return sealed('unconfirmed');
      }
      await this.vanished(folder, look.error);
      return sealed('handled');
    }
    if (!look.value.isDirectory()) {
      await this.vanished(folder, notAFolder());
      return sealed('handled');
    }
    const identity = this.identityOff ? null : identityOf(look.value);
    if (folder.identity === null) {
      folder.identity = identity;
      return sealed('real');
    }
    const sameness = this.gate.open(
      folder,
      'tracked',
      await this.compareIdentity(folder, identity),
    );
    if (sameness.kind !== 'seen') return sealed('handled');
    if (sameness.value === 'replaced') {
      this.replaced(folder);
      return sealed('handled');
    }
    if (sameness.value !== 'same') {
      await this.vanished(folder, sameness.value.gone);
      return sealed('handled');
    }
    return sealed('real');
  }

  /**
   * Lists `folder` (ignored names and links left out), `lstat`s its files if it is stamped, then
   * confirms the folder. Returns null when nothing read may be used; the failure, or what the
   * confirmation found, has been dealt with then. Errors of single files are reported only once
   * the folder is confirmed, so nothing read through a link is reported either.
   */
  private async survey(folder: Folder): Promise<Sealed<Survey | null>> {
    const entries = this.gate.open(folder, 'self', await this.reads.list(folder));
    if (entries.kind === 'off') return sealed(null);
    if (entries.kind === 'failed') {
      await this.listFailed(folder, entries.error);
      return sealed(null);
    }
    const listing = new Map<string, Kind>();
    for (const entry of entries.value) {
      if (this.ignoredName(folder.rel, entry.name)) continue;
      if (entry.isFile()) listing.set(entry.name, 'file');
      else if (entry.isDirectory()) listing.set(entry.name, 'dir');
    }
    const stamped = this.gate.open(folder, 'self', await this.stampAll(folder, listing));
    if (stamped.kind !== 'seen') return sealed(null);
    const confirmed = this.gate.open(folder, 'tracked', await this.confirm(folder));
    if (confirmed.kind !== 'seen' || confirmed.value !== 'real') return sealed(null);
    const probes = stamped.value;
    folder.listing = listingConfirmed(folder.listing);
    if (folder.rel !== '') {
      const [parentRel, name] = splitRel(folder.rel);
      this.folders.get(parentRel)?.subsToRetry.delete(name); // added and confirmed: back
    }
    if (folder.rel === '') this.rootLost = false; // polling: the pass found the root again
    if (!probes) return sealed({ listing, stamps: null });
    folder.stamps ??= new Map(); // stamped from now on (polling mode: always)
    const stamps = new Map<string, string | null>();
    for (const [name, probe] of probes) {
      if (probe.state === 'error') {
        // This file only: reported once, its state left as it was.
        this.reportEntryFailure(folder, name, probe.error);
        stamps.set(name, null);
      } else if (probe.state === 'found') {
        folder.reported.entries.delete(name);
        if (probe.kind === 'file') stamps.set(name, probe.stamp);
      }
    }
    return sealed({ listing, stamps });
  }

  private detachFromParent(rel: string): void {
    if (rel === '') return;
    const [parentRel, name] = splitRel(rel);
    this.folders.get(parentRel)?.subs.delete(name);
  }

  // ---- tree maintenance ----------------------------------------------------

  /**
   * Events mode: takes the folder's identity, THEN opens its watch, so a folder replaced in
   * between shows up as another identity at the confirmation after its listing. No watch is
   * opened on a path whose `lstat` does not show a directory (gone, a file, a link: a retry never
   * opens one through a link). The vault folder is then lost (`lost`: the caller reads nothing
   * below it); any other folder stays without a watch, the timer is armed, and the listing that
   * follows decides what it is (`absent`). An `lstat` that fails with another error leaves the
   * identity unknown and opens the watch. A watch that cannot be opened is reported once per
   * episode (`watchFailed`), not on every retry.
   */
  private async watchFolder(folder: Folder): Promise<Sealed<WatchOpening>> {
    if (this.pollMs !== null || this.closed || handleOf(folder.watch)) return sealed('skipped');
    const look = this.gate.open(folder, 'self', await this.reads.self(folder));
    if (look.kind === 'off') return sealed('skipped');
    let notThere: unknown = null;
    if (look.kind === 'seen') {
      folder.identity = this.identityOff ? null : identityOf(look.value);
      if (!look.value.isDirectory()) notThere = notAFolder();
    } else {
      folder.identity = null;
      if (isGone(look.error)) notThere = look.error;
    }
    if (notThere !== null) {
      // The vault path is no real folder (gone, a link, a file): lost here, before anything
      // below it is read.
      if (folder.rel === '') {
        folder.identity = null;
        this.loseRoot(notThere);
        return sealed('lost');
      }
      this.armRetry(); // still without a watch: the listing that follows decides what it is
      return sealed('absent');
    }
    try {
      const handle = this.watchDir(folder.abs, (eventType, filename) =>
        this.onWatchEvent(folder, filename, eventType),
      );
      handle.on('error', (error) => this.onHandleError(folder, handle, error));
      folder.watch = watchOpened(folder.watch, handle);
      return sealed('opened');
    } catch (error) {
      const step = watchFailed(folder.watch);
      folder.watch = step.watch;
      if (step.report) this.fail(error);
      this.armRetry();
      return sealed('failed');
    }
  }

  /** Attach the watch, then list, record the files and recurse; `announce` emits `create`s. A
   *  folder whose listing cannot be confirmed stays recorded, empty and watched (`survey`). */
  private async addSubtree(rel: string, announce: boolean): Promise<void> {
    if (this.closed) return;
    const abs = rel === '' ? this.root : path.join(this.root, ...rel.split('/'));
    const [parentRel, name] = splitRel(rel);
    const remembered = rel !== '' && this.folders.get(parentRel)?.subsToRetry.has(name) === true;
    const folder = newFolder(rel, abs, { eventsMode: this.pollMs === null, remembered });
    this.folders.set(rel, folder);
    const opening = this.gate.open(folder, 'self', await this.watchFolder(folder));
    if (opening.kind !== 'seen' || opening.value === 'lost') return;
    const surveyed = this.gate.open(folder, 'self', await this.survey(folder));
    if (surveyed.kind !== 'seen' || !surveyed.value) return;
    const { listing, stamps } = surveyed.value;
    await this.gate.steps(
      folder,
      'below',
      [...listing].map(([name, kind]) => () => {
        const entryRel = childRel(rel, name);
        if (kind === 'dir') {
          folder.subs.add(name);
          return this.addSubtree(entryRel, announce);
        }
        const stamp = stamps ? stamps.get(name) : null;
        if (stamps && (stamp === undefined || stamp === null)) return;
        folder.files.add(name);
        if (stamp) setStamp(folder, name, stamp);
        if (announce) this.emit('create', entryRel);
      }),
    );
  }

  /** Whether a listing of `folder` compares its files by stamps: always in polling mode; in events
   *  mode while it has no watch (`watchMissing`), so that an edit, which a listing alone cannot
   *  show, is found by the retry tick and not only by the timed reconcile. */
  private stamping(folder: Folder): boolean {
    return this.pollMs !== null || watchMissing(folder.watch) || folder.stamps !== null;
  }

  /** Records what `probes` (one `stampAll`, confirmed) found for the files `folder` knows. */
  private recordStamps(folder: Folder, probes: Map<string, Probe>): void {
    for (const [name, probe] of probes) {
      if (probe.state === 'found' && probe.kind === 'file' && folder.files.has(name)) {
        setStamp(folder, name, probe.stamp);
      }
    }
    folder.stamps ??= new Map();
  }

  /** Its watch is back: its events say what changes from now on, and stamps would go stale. */
  private dropStamps(folder: Folder): void {
    folder.stamps = null;
  }

  /** One `lstat` per listed file of a stamped folder (bounded concurrency); else null. */
  private stampAll(
    folder: Folder,
    listing: Map<string, Kind>,
  ): Promise<Sealed<Map<string, Probe> | null>> | Sealed<null> {
    if (!this.stamping(folder)) return sealed(null);
    const names = [...listing].filter(([, kind]) => kind === 'file').map(([name]) => name);
    return this.reads.stampAll(folder, names, POLL_STAT_CONCURRENCY);
  }

  /** Close the watches of `rel` and every tracked folder below it; emit `delete` for their files.
   *  Never for the root: a vault folder that is gone is lost (`loseRoot`), not removed. */
  private removeSubtree(rel: string): void {
    if (rel === '') return;
    const prefix = `${rel}/`;
    const doomed = [...this.folders.values()]
      .filter((f) => f.rel === rel || f.rel.startsWith(prefix))
      .sort(byRel);
    for (const folder of doomed) {
      closeQuietly(handleOf(folder.watch));
      this.folders.delete(folder.rel);
      for (const name of folder.files) this.emit('delete', childRel(folder.rel, name));
    }
    this.detachFromParent(rel);
  }

  /** List `folder` and, once that listing is confirmed, bring it in line. False when the listing
   *  was not used. A throwing `reconcile` propagates. A folder that is watched again and still
   *  kept stamps (the tick that reopened its watch could not use its listing) has had them
   *  compared by this listing: from now on its watch says what changes, so they are dropped,
   *  whether a tick or a flush made the listing. A folder without a watch (or polling mode) keeps
   *  them: they are how it is compared. */
  private async refresh(folder: Folder, queued: Set<string | null>): Promise<Sealed<boolean>> {
    const surveyed = this.gate.open(folder, 'self', await this.survey(folder));
    if (surveyed.kind !== 'seen' || !surveyed.value) return sealed(false);
    const { listing, stamps } = surveyed.value;
    await this.gate.steps(folder, 'below', [
      () => this.reconcile(folder, listing, stamps, queued),
      () => {
        if (folder.stamps && handleOf(folder.watch)) this.dropStamps(folder);
      },
    ]);
    return sealed(true);
  }

  /** Events mode: is the known subfolder `name` of `folder` another folder than the one watched
   *  (`identity`: what an `lstat` of it says now)? If so it is dropped (`delete`s, watches
   *  closed), and the caller's listing adds it again. */
  private async dropIfReplaced(
    folder: Folder,
    name: string,
    identity: string | null,
  ): Promise<Sealed<boolean>> {
    const child = this.folders.get(childRel(folder.rel, name));
    if (!child) return sealed(false);
    const sameness = this.gate.open(child, 'tracked', await this.compareIdentity(child, identity));
    // Gone on the re-read: the caller's listing decides.
    if (sameness.kind !== 'seen' || sameness.value !== 'replaced') return sealed(false);
    this.removeSubtree(child.rel);
    return sealed(true);
  }

  /**
   * Bring `folder` in line with a fresh, confirmed listing. `stamps` (a stamped folder) decides
   * `update`s from stamp changes; `queued` (events) names the known files an event mentioned, and
   * decides for a known file with no stamp recorded yet (events mode: the folder had a watch),
   * whose stamp is then recorded.
   */
  private reconcile(
    folder: Folder,
    listing: Map<string, Kind>,
    stamps: Map<string, string | null> | null,
    queued: Set<string | null>,
  ): Promise<void> {
    // An entry that is no longer listed has no failure left to remember, and a sub-folder to
    // try again that is no longer listed as one has nothing left to try.
    for (const name of [...folder.reported.entries]) {
      if (!listing.has(name)) folder.reported.entries.delete(name);
    }
    for (const name of [...folder.subsToRetry]) {
      if (listing.get(name) !== 'dir') folder.subsToRetry.delete(name);
    }
    const steps: Step[] = [];
    if (this.pollMs === null && queued.size > 0) {
      steps.push(() => this.dropReplacedSubs(folder, listing, queued));
    }
    for (const [name, kind] of listing) {
      steps.push(() => {
        if (kind === 'file') {
          this.reconcileFile(folder, name, stamps, queued);
        } else if (!folder.subs.has(name)) {
          folder.subs.add(name);
          return this.addSubtree(childRel(folder.rel, name), true);
        }
      });
    }
    steps.push(() => {
      for (const name of [...folder.files]) {
        if (stamps?.get(name) === null) continue;
        if (listing.get(name) !== 'file' || (stamps && !stamps.has(name))) {
          this.forgetFile(folder, name);
        }
      }
      for (const name of [...folder.subs]) {
        if (listing.get(name) !== 'dir') this.removeSubtree(childRel(folder.rel, name));
      }
    });
    return this.gate.steps(folder, 'below', steps);
  }

  /** Events mode: a known subfolder an event named (every one, for a nameless event) may have
   *  been replaced by another of the same name; one `lstat` each tells. A replaced one is
   *  dropped here and added again by `reconcile`'s listing loop. */
  private dropReplacedSubs(
    folder: Folder,
    listing: Map<string, Kind>,
    queued: Set<string | null>,
  ): Promise<void> {
    const named = [...folder.subs].filter(
      (name) => listing.get(name) === 'dir' && (queued.has(name) || queued.has(null)),
    );
    return this.gate.steps(
      folder,
      'below',
      named.map((name) => async () => {
        const probe = this.gate.open(folder, 'below', await this.reads.probe(folder, name));
        if (probe.kind !== 'seen') return;
        const found = probe.value;
        if (found.state === 'found' && found.kind === 'dir') {
          await this.dropIfReplaced(folder, name, found.identity);
        }
      }),
    );
  }

  /** One listed file of a confirmed listing: new (`create`), changed (an event named it, or its
   *  stamp moved: `update`), or unchanged (a first stamp is recorded, not compared). */
  private reconcileFile(
    folder: Folder,
    name: string,
    stamps: Map<string, string | null> | null,
    queued: Set<string | null>,
  ): void {
    // `stamp`: what an `lstat` of it shows now, for a stamped folder; null when none is kept.
    const stamp = stamps ? stamps.get(name) : null;
    if (stamps && (stamp === undefined || stamp === null)) return;
    const rel = childRel(folder.rel, name);
    const recorded = folder.stamps?.get(name);
    if (!folder.files.has(name)) {
      folder.files.add(name);
      if (stamp) setStamp(folder, name, stamp);
      this.emit('create', rel);
    } else if (queued.has(name) || (stamp && recorded !== undefined && recorded !== stamp)) {
      // An event named it, or its stamp moved.
      if (stamp) setStamp(folder, name, stamp);
      this.emit('update', rel);
    } else if (stamp && recorded !== stamp) {
      setStamp(folder, name, stamp); // its first stamp: recorded, not compared
    }
  }

  // ---- initial scan --------------------------------------------------------

  private async initialScan(): Promise<void> {
    try {
      await this.addSubtree('', false);
    } catch (error) {
      this.fail(error);
    }
  }

  // ---- events mode ---------------------------------------------------------

  /** `eventType` as the OS gave it: `change` (a file's content or metadata) or `rename` (an entry
   *  added, removed or renamed; also anything else). */
  private onWatchEvent(folder: Folder, filename: string | null, eventType: string): void {
    if (this.closed) return;
    if (filename !== null && this.ignoredName(folder.rel, filename)) return;
    let queued = this.queue.get(folder.rel);
    if (!queued) {
      queued = { names: new Set(), rename: false };
      this.queue.set(folder.rel, queued);
    }
    queued.names.add(filename);
    if (eventType !== 'change') queued.rename = true;
    this.armFlush();
  }

  private armFlush(): void {
    if (this.closed || this.flushTimer || this.flushing || this.queue.size === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const batch = [...this.queue].sort(([a], [b]) => (a < b ? -1 : 1));
      this.queue.clear();
      this.flushing = true;
      this.run(
        () => this.flush(batch),
        () => {
          this.flushing = false;
        },
      );
    }, this.coalesceMs);
    this.flushTimer.unref();
  }

  private async flush(batch: [string, Queued][]): Promise<void> {
    let recovered = false;
    for (const [rel, queued] of batch) {
      // While the root is lost the retry tick lists everything once it is back.
      if (this.closed || this.rootLost) return;
      const folder = this.folders.get(rel);
      if (!folder) continue;
      try {
        if (await this.flushFolder(folder, queued)) recovered = true;
      } catch (error) {
        this.fail(error);
      }
    }
    // A listing that failed (and was reported) works again: events named in the meantime went to
    // listings that failed, so the caller reconciles, as after a retry tick that brings a folder
    // back. One report for the whole batch.
    if (recovered && !this.closed && !this.rootLost) this.reportResumed();
  }

  /**
   * Only `change` events whose names are all known take the `lstat` route. A `rename` event goes
   * through a listing whatever it names: a rename can be reported with the old name alone, and on
   * a disk that ignores letter case the old name still answers `lstat`, so only a listing shows
   * what is there now. So does a folder whose last listing was not used (what is known may be
   * stale), and an event without a name or with a name not known.
   */
  private async flushFolder(folder: Folder, queued: Queued): Promise<boolean> {
    const names = queued.names;
    // Unconfirmed before this flush: a confirmed listing now is a recovery (the caller is told).
    const was = unconfirmed(folder.listing);
    const allKnown =
      !was &&
      !queued.rename &&
      [...names].every((n) => n !== null && (folder.files.has(n) || folder.subs.has(n)));
    if (allKnown && (await this.flushKnown(folder, names as Set<string>))) return false;
    try {
      const refreshed = this.gate.open(folder, 'tracked', await this.refresh(folder, names));
      return refreshed.kind === 'seen' && refreshed.value && was;
    } finally {
      if (names.has(null)) {
        this.fail(
          new Error(
            'A change arrived without a file name; events mode cannot compare sizes and dates, so the caller should reconcile.',
          ),
        );
      }
    }
  }

  /** The `lstat` route of a flush: every queued name is known and every event was of the
   *  `change` type. True when the flush is done; false when what the `lstat`s found takes a
   *  listing to decide (a name now of the other kind, a known sub-folder replaced). */
  private async flushKnown(folder: Folder, names: Set<string>): Promise<boolean> {
    const probes = new Map<string, Probe>();
    for (const name of names) {
      const probe = this.gate.open(folder, 'below', await this.reads.probe(folder, name));
      if (probe.kind !== 'seen') return true;
      probes.set(name, probe.value);
    }
    // Every `lstat` above went through the folder: confirm it before anything found is used.
    const confirmed = this.gate.open(folder, 'tracked', await this.confirm(folder));
    if (confirmed.kind !== 'seen' || confirmed.value !== 'real') return true;
    const kinds = new Map<string, Kind | null>();
    let relist = false;
    for (const [name, probe] of probes) {
      if (probe.state === 'error') {
        // Any other error concerns this name only: report it once, leave its state, go on.
        this.reportEntryFailure(folder, name, probe.error);
        continue;
      }
      if (probe.state === 'found') folder.reported.entries.delete(name);
      kinds.set(name, probe.state === 'found' ? probe.kind : null);
      // A known subfolder replaced by another of the same name: the listing adds the new one.
      if (probe.state === 'found' && probe.kind === 'dir' && folder.subs.has(name)) {
        const dropped = this.gate.open(
          folder,
          'below',
          await this.dropIfReplaced(folder, name, probe.identity),
        );
        if (dropped.kind !== 'seen') return true;
        if (dropped.value) relist = true;
      }
    }
    // The other kind under a known name decides nothing here: the listing path picks it up.
    const swapped = [...kinds].some(([name, kind]) =>
      folder.files.has(name) ? kind === 'dir' : kind === 'file',
    );
    if (swapped || relist) return false;
    for (const [name, kind] of kinds) {
      const rel = childRel(folder.rel, name);
      if (folder.files.has(name)) {
        if (kind === 'file') this.emit('update', rel);
        else this.forgetFile(folder, name);
      } else if (kind !== 'dir') {
        this.removeSubtree(rel);
      }
    }
    return true;
  }

  /** A known file of `folder` is gone: forgotten, with its stamp and its failure mark, and
   *  reported deleted. */
  private forgetFile(folder: Folder, name: string): void {
    folder.files.delete(name);
    folder.stamps?.delete(name);
    folder.reported.entries.delete(name);
    this.emit('delete', childRel(folder.rel, name));
  }

  /** A watch reported an error: it is closed at once (`watchBroke`), and a job handles the break
   *  (`handleBreak`). */
  private onHandleError(folder: Folder, handle: DirWatchHandle, error: unknown): void {
    if (this.closed || handleOf(folder.watch) !== handle) return;
    closeQuietly(handle);
    folder.watch = watchBroke(folder.watch);
    this.run(async () => {
      let outcome: 'handled' | 'abandoned' | 'threw' = 'threw';
      try {
        outcome = (await this.handleBreak(folder, error)) ? 'handled' : 'abandoned';
      } finally {
        // Ended before its report, or threw (the chain reports what it threw): the folder is
        // left without a watch, never `broken`. After a throw nothing else has armed the timer
        // that tries it again.
        if (outcome !== 'handled') folder.watch = breakAbandoned(folder.watch);
        if (outcome === 'threw' && this.gate.check(folder, 'below')) this.armRetry();
      }
    });
  }

  /** The job of a break: takes the stamps (without a watch the folder is compared by them, so an
   *  edit from here on shows at the next tick), confirms the folder, and opens the episode,
   *  reporting the break once per episode; when the confirmation failed too, its own report
   *  stands for it. False when it ended before that: the folder was dropped, or the vault folder
   *  lost or replaced, which deals with it. */
  private async handleBreak(folder: Folder, error: unknown): Promise<boolean> {
    if (!this.gate.check(folder, 'below')) return false;
    const known = new Map<string, Kind>([...folder.files].map((name) => [name, 'file']));
    const stamped = this.gate.open(folder, 'below', await this.stampAll(folder, known));
    if (stamped.kind !== 'seen') return false;
    const confirmed = this.gate.open(folder, 'tracked', await this.confirm(folder));
    if (confirmed.kind !== 'seen' || confirmed.value === 'handled') return false;
    const confirmation = confirmed.value;
    if (confirmation === 'real' && stamped.value) this.recordStamps(folder, stamped.value);
    const step = breakHandled(folder.watch, confirmation === 'real');
    folder.watch = step.watch;
    if (step.report) this.fail(error);
    this.armRetry();
    return true;
  }

  // ---- events mode: the retry timer ----------------------------------------

  /** Arms the retry timer (events mode), unless it is armed already. A tick re-arms it while
   *  anything is left to retry. */
  private armRetry(): void {
    if (this.pollMs !== null || this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => this.onRetryTimer(), this.retryMs);
    this.retryTimer.unref();
  }

  /** What the retry timer runs when it fires: one `retryTick` on the job chain. */
  private onRetryTimer(): void {
    this.retryTimer = null;
    this.run(() => this.retryTick());
  }

  /**
   * One retry, on the job chain, in path order, root first.
   * - A lost root: nothing is opened or listed unless `lstat` shows a directory at the vault path.
   *   Only a confirmed listing of the root finds it again; if its listing or confirmation fails,
   *   what this tick opened is closed again and nothing more is reported.
   * - A folder holding sub-folders to try again (`subsToRetry`) is listed again, which tries
   *   them; nothing is reported for it unless its own watch or listing came back.
   * - A folder in a watch-failure episode whose watch is alive (`back`) only counts
   *   (`aliveTick`): the first such tick of the episode reports its resume, `settleTicks` of them
   *   in a row end it; one that also holds sub-folders to try again is listed as well, the
   *   episode or not. Any other due folder gets its identity and a watch if it has none
   *   (silently within an episode), and is listed and reconciled; one still without a watch is
   *   also compared by stamps (`stamping`: one `lstat` per file, what a polling pass costs), so
   *   an edit in it is reported at the next tick. A folder whose watch opens again in this tick
   *   is still compared once, against what was recorded while it had none, and then its stamps
   *   are dropped (`dropStamps`).
   * One `WATCH_RESUMED_CODE` error when at least one folder came back in this tick: the first
   * alive tick of an episode, a folder watched and confirmed again outside an episode, or the
   * lost root found again (with or without a watch: what changed while it was gone was missed
   * either way). Nothing when none did.
   */
  private async retryTick(): Promise<void> {
    const wasLost = this.rootLost;
    try {
      if (wasLost && !(await this.rootIsBack())) return;
      let resumed = 0;
      for (const folder of [...this.folders.values()].filter(due).sort(byRel)) {
        // The root comes first; while it is lost no other folder is looked at.
        if (this.closed || (this.rootLost && folder.rel !== '')) return;
        if (!this.live(folder)) continue;
        const outcome = await this.retryFolder(folder, wasLost && folder.rel === '');
        if (outcome === 'stop') return;
        if (outcome === 'resumed') resumed += 1;
      }
      if (resumed > 0 && !this.rootLost) this.reportResumed();
    } finally {
      if (this.rootLost || [...this.folders.values()].some(due)) this.armRetry();
    }
  }

  /** Polling: every pass starts with one `lstat` of the vault path. Gone, a link or a file: the
   *  vault folder is lost there (reported once), and the pass reads nothing below it. Any other
   *  error goes on to the listing, which decides; a transient error never loses the vault
   *  folder. */
  private async vaultIsFolder(): Promise<boolean> {
    let notThere: unknown;
    try {
      if ((await fs.lstat(this.root)).isDirectory()) return !this.closed;
      notThere = notAFolder();
    } catch (error) {
      if (!isGone(error)) return !this.closed;
      notThere = error;
    }
    this.loseRoot(notThere);
    return false;
  }

  /** A tick while the vault folder is lost: is a real directory at its path again? Nothing is
   *  opened or listed until one is. */
  private async rootIsBack(): Promise<boolean> {
    try {
      if (!(await fs.lstat(this.root)).isDirectory()) return false;
    } catch {
      return false; // still gone, or not readable: the next tick looks again
    }
    return !this.closed;
  }

  /** One due folder in a tick. A watch opened again in an episode that is alive only counts
   *  (`aliveTick`); any other due folder is brought back (`bringBack`). */
  private async retryFolder(folder: Folder, rootFoundAgain: boolean): Promise<RetryOutcome> {
    if (folder.watch.kind === 'back' && !unconfirmed(folder.listing)) {
      const step = aliveTick(folder.watch, this.settleTicks);
      folder.watch = step.watch;
      const resumed = step.report === 'resume';
      if (!retriesSubs(folder)) return resumed ? 'resumed' : 'quiet';
      // It also remembers sub-folders to try again: one listing of it, as for any due folder.
      // That listing earns no resume of its own (the folder is watched and its listing was
      // confirmed); the alive tick's resume, if this was the first, stands.
      const outcome = await this.bringBack(folder, false);
      return resumed || outcome === 'resumed' ? 'resumed' : outcome;
    }
    return this.bringBack(folder, rootFoundAgain);
  }

  /**
   * Brings one due folder back: opens its watch if it has none (silently within an episode),
   * lists and reconciles it (compared by stamps while it had no watch, the tick that opens the
   * watch included), and drops the stamps once it is watched again. `rootFoundAgain`: the folder
   * is the vault folder, lost until this tick; if its listing is not usable, what the tick opened
   * is closed again and the tick ends (`stop`). Counts as `resumed` when it came back: a failed
   * listing recovered (it had its own report), a watch open again outside an episode (within one,
   * a watch opened again counts from the next tick on), or the vault folder found again.
   */
  private async bringBack(folder: Folder, rootFoundAgain: boolean): Promise<RetryOutcome> {
    const episode = inEpisode(folder.watch);
    const wasUnconfirmed = unconfirmed(folder.listing);
    const hadWatch = handleOf(folder.watch) !== null;
    // The vault path was no folder when its watch was to be opened: lost there (`unwatchAll`,
    // reported unless it was lost already); the tick goes no further.
    const opening = this.gate.open(folder, 'tracked', await this.watchFolder(folder));
    if (opening.kind !== 'seen') return 'quiet';
    if (opening.value === 'lost') return 'stop';
    let refreshed: Sealed<boolean>;
    try {
      refreshed = await this.refresh(folder, new Set());
    } catch (error) {
      this.reportPassFailure(folder, error);
      // Watched again all the same: its events say what changes from now on (the report makes
      // the caller reconcile what this listing did not get to).
      if (folder.stamps && handleOf(folder.watch)) this.dropStamps(folder);
      return 'quiet';
    }
    const look = this.gate.open(folder, 'tracked', refreshed);
    const confirmed = look.kind === 'seen' && look.value;
    if (rootFoundAgain && (this.rootLost || !confirmed)) {
      this.unwatchAll(); // the vault path is still no usable folder
      return 'stop';
    }
    if (!confirmed) return 'quiet';
    folder.reported.pass = false;
    const watched = handleOf(folder.watch) !== null;
    // Watched again: what was recorded has just been compared; from now on, events.
    if (watched && folder.stamps) this.dropStamps(folder);
    if (rootFoundAgain) {
      // Found again, with or without a watch: what changed meanwhile was missed either way;
      // within an episode this is its resume.
      if (episode) folder.watch = resumeReported(folder.watch);
      return 'resumed';
    }
    // A watch opened again in this tick, outside an episode; a folder that only had sub-folders
    // to try again was watched all along and does not count.
    return wasUnconfirmed || (watched && !hadWatch && !episode) ? 'resumed' : 'quiet';
  }

  /** One report for every folder a tick brought back: the caller reconciles. */
  private reportResumed(): void {
    this.fail(
      Object.assign(
        new Error(
          'The watcher is watching again after a gap; changes made meanwhile may have been missed, so the caller should reconcile.',
        ),
        { code: WATCH_RESUMED_CODE },
      ),
    );
  }

  // ---- polling mode --------------------------------------------------------

  private schedulePoll(): void {
    if (this.closed || this.pollMs === null) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      this.active += 1;
      this.pass()
        .catch((error) => this.fail(error))
        .finally(() => {
          this.active -= 1;
          this.settle();
          this.schedulePoll();
        });
    }, this.pollMs);
    this.pollTimer.unref();
  }

  /** One pass over every folder, parents first. It is also the retry: a pass stops as soon as the
   *  root is lost, and the next one starts with the root again, once an `lstat` shows a real
   *  folder at the vault path (as a retry tick does in events mode): until then nothing is listed
   *  there, so nothing is read through a link left at the vault's path. */
  private async pass(): Promise<void> {
    // Lost: nothing until an `lstat` shows a real folder there; else gone, a link or a file loses
    // it.
    if (!(await (this.rootLost ? this.rootIsBack() : this.vaultIsFolder()))) return;
    const rels = [...this.folders.keys()].sort();
    for (const rel of rels) {
      if (this.closed) return;
      const folder = this.folders.get(rel);
      if (!folder) continue;
      // Only a pass that got through its listing, stamps and reconcile clears `reported.pass`.
      try {
        const refreshed = this.gate.open(folder, 'tracked', await this.refresh(folder, new Set()));
        if (refreshed.kind === 'seen' && refreshed.value) folder.reported.pass = false;
      } catch (error) {
        this.reportPassFailure(folder, error);
      }
      if (this.rootLost) return;
    }
  }
}

/** The error for a link or a file found where a folder was. */
function notAFolder(): Error {
  return Object.assign(new Error('A link or a file is where a folder was.'), { code: 'ENOTDIR' });
}

/** Closes an OS watch, if there is one; a handle that is already closed is no error. */
function closeQuietly(handle: DirWatchHandle | null): void {
  if (!handle) return;
  try {
    handle.close();
  } catch {
    // already closed
  }
}

/** Records the stamp of the known file `name` of a stamped folder. */
function setStamp(folder: Folder, name: string, stamp: string): void {
  folder.stamps ??= new Map();
  folder.stamps.set(name, stamp);
}
