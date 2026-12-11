/**
 * What comes back on its own: the retry tick of events mode and the pass of polling mode. Both
 * look again at what failed, and both report a recovery once (`WATCH_RESUMED_CODE`).
 *
 * Owns: in events mode (`Retry`) the retry timer (armed while the vault folder is lost or a folder
 * is due) and the timer of the vault path check (`VaultRoot.checkPath`, once per retry period,
 * always armed while the watcher is open, W7); in polling mode (`Poll`) the poll timer. None
 * counts for `whenIdle()`; a running tick or check does (each is a job on the chain), and so does
 * a running pass. `Retry` writes a folder's `watch` (a tick that finds a reopened watch alive),
 * `stamps` (dropped once a reopened watch's listing has compared them) and `reported.pass`
 * (cleared), and has the core distrust a folder's listing when its refresh threw
 * (`Outlet.distrustListing`); `Poll` writes `reported.pass` (cleared).
 * May ask: the chain, the gate, the tracked folders, the vault folder's rule (a tick or a pass
 * starts by asking it, and stops where it is lost), the watches, the listing, and to report.
 * Never: reads the disk itself.
 */
import type { Chain, Core, Outlet } from './folder-watch-core.ts';
import type { Listing } from './folder-watch-listing.ts';
import type { Gate, Look } from './folder-watch-look.ts';
import type { RetryArm, TickStart, VaultRoot } from './folder-watch-root.ts';
import {
  aliveTick,
  type Folder,
  handleOf,
  inEpisode,
  retriesSubs,
  unconfirmed,
} from './folder-watch-state.ts';
import { dropStamps, type Tree } from './folder-watch-tree.ts';
import type { Watches } from './folder-watch-watches.ts';

/** What one due folder came to in a retry tick: brought back (it counts for the tick's one
 *  `WATCH_RESUMED` report), nothing to report, or the end of the tick (the vault folder is still
 *  not usable). */
type RetryOutcome = 'resumed' | 'quiet' | 'stop';

export interface RetryDeps {
  retryMs: number;
  settleTicks: number;
  chain: Chain;
  outlet: Pick<Outlet, 'resumed' | 'failPass' | 'distrustListing'>;
  gate: Gate;
  tree: Pick<Tree, 'dueSorted' | 'anyDue' | 'holds'>;
  root: Pick<VaultRoot, 'lost' | 'blocks' | 'retryLost' | 'afterRetryListing' | 'checkPath'>;
  watches: Pick<Watches, 'open'>;
  listing: Pick<Listing, 'refresh'>;
}

/** Events mode: the retry timer and its tick, and the timer of the vault path check. */
export class Retry implements RetryArm {
  readonly #deps: RetryDeps;
  #timer: NodeJS.Timeout | null = null;
  #pathCheck: NodeJS.Timeout | null = null;
  #delay = 0;
  #dueAt = 0;

  constructor(deps: RetryDeps) {
    this.#deps = deps;
  }

  get armed(): boolean {
    return this.#timer !== null;
  }

  /** The delay the timer was armed with; null when it is not armed. */
  get delay(): number | null {
    return this.#timer ? this.#delay : null;
  }

  arm(): void {
    if (this.#timer) return;
    this.#set(this.#deps.retryMs);
  }

  /** Arms the timer to fire within `ms`, never later than the retry period (`VaultRoot.lose`
   *  asks this on a loss, for the first retry): a timer armed to fire later is set again, one due
   *  sooner is kept. */
  soon(ms: number): void {
    const delay = Math.min(ms, this.#deps.retryMs);
    if (this.#timer && this.#dueAt <= Date.now() + delay) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#set(delay);
  }

  get pathCheckArmed(): boolean {
    return this.#pathCheck !== null;
  }

  /** Arms the timer of the vault path check (`VaultRoot.checkPath`), one retry period away. */
  pathCheckLater(): void {
    if (this.#deps.chain.closed || this.#pathCheck) return;
    this.#pathCheck = setTimeout(() => this.firePathCheck(), this.#deps.retryMs);
    this.#pathCheck.unref();
  }

  /** What that timer does when it fires (cleared first, if armed): one vault path check on the
   *  job chain, and the timer armed again once it is over. */
  firePathCheck(): void {
    if (this.#pathCheck) clearTimeout(this.#pathCheck);
    this.#pathCheck = null;
    this.#deps.chain.run(
      () => this.#deps.root.checkPath(),
      () => this.pathCheckLater(),
    );
  }

  tickNow(): void {
    this.#deps.chain.run(() => this.#tick());
  }

  /** What the timer does when it fires (cleared first, if armed): one tick on the job chain. */
  fire(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.tickNow();
  }

  /** `close()`: both timers cleared. */
  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#pathCheck) clearTimeout(this.#pathCheck);
    this.#timer = null;
    this.#pathCheck = null;
  }

  #set(delay: number): void {
    if (this.#deps.chain.closed) return;
    this.#delay = delay;
    this.#dueAt = Date.now() + delay;
    this.#timer = setTimeout(() => this.fire(), delay);
    this.#timer.unref();
  }

  /**
   * One retry, on the job chain, in path order, the vault folder first.
   * - A lost vault folder: nothing is opened or listed unless `lstat` shows a directory at the
   *   vault path. Only a confirmed listing of it finds it again; if its listing or confirmation
   *   fails, what this tick opened is closed again and nothing more is reported.
   * - A folder holding sub-folders to try again (`subsToRetry`) is listed again, which tries
   *   them; nothing is reported for it unless its own watch or listing came back.
   * - A folder in a watch-failure episode whose watch is alive (`back`) only counts
   *   (`aliveTick`): the first such tick of the episode reports its resume, `settleTicks` of them
   *   in a row end it; one that also holds sub-folders to try again is listed as well, the
   *   episode or not. Any other due folder gets its identity and a watch if it has none
   *   (silently within an episode), and is listed and reconciled; one still without a watch is
   *   also compared by stamps (one `lstat` per file, what a polling pass costs), so an edit in it
   *   is reported at the next tick. A folder whose watch opens again in this tick is still
   *   compared once, against what was recorded while it had none, and then its stamps are
   *   dropped.
   * One `WATCH_RESUMED_CODE` error when at least one folder came back in this tick: the first
   * alive tick of an episode, a folder watched and confirmed again outside an episode, or the
   * lost vault folder found again (with or without a watch: what changed while it was gone was
   * missed either way). Nothing when none did.
   */
  async #tick(): Promise<void> {
    const { chain, outlet, tree, root } = this.#deps;
    try {
      let start: TickStart = 'notLost';
      if (root.lost) {
        if (!(await root.retryLost())) return;
        start = 'foundAgain';
      }
      let resumed = 0;
      for (const folder of tree.dueSorted()) {
        // The vault folder comes first; while it is lost no other folder is looked at.
        if (chain.closed || root.blocks(folder, 'self')) return;
        if (!tree.holds(folder)) continue;
        const outcome = await this.#retryFolder(folder, start);
        if (outcome === 'stop') return;
        if (outcome === 'resumed') resumed += 1;
      }
      if (resumed > 0 && !root.lost) outlet.resumed();
    } finally {
      if (root.lost || tree.anyDue()) this.arm();
    }
  }

  /** One due folder in a tick. A watch opened again in an episode that is alive only counts
   *  (`aliveTick`); any other due folder is brought back (`#bringBack`). */
  async #retryFolder(folder: Folder, start: TickStart): Promise<RetryOutcome> {
    if (folder.watch.kind === 'back' && !unconfirmed(folder.listing)) {
      const step = aliveTick(folder.watch, this.#deps.settleTicks);
      folder.watch = step.watch;
      const resumed = step.report === 'resume';
      if (!retriesSubs(folder)) return resumed ? 'resumed' : 'quiet';
      // It also remembers sub-folders to try again: one listing of it, as for any due folder.
      // That listing earns no resume of its own (the folder is watched and its listing was
      // confirmed); the alive tick's resume, if this was the first, stands.
      const outcome = await this.#bringBack(folder, 'notLost');
      return resumed || outcome === 'resumed' ? 'resumed' : outcome;
    }
    return this.#bringBack(folder, start);
  }

  /**
   * Brings one due folder back: opens its watch if it has none (silently within an episode),
   * lists and reconciles it (compared by stamps while it had no watch, the tick that opens the
   * watch included), and drops the stamps once it is watched again. Counts as `resumed` when it
   * came back: a failed listing recovered (it had its own report), a watch open again outside an
   * episode (within one, a watch opened again counts from the next tick on), or the vault folder
   * found again (`VaultRoot.afterRetryListing`, which also ends the tick when it is not).
   */
  async #bringBack(folder: Folder, start: TickStart): Promise<RetryOutcome> {
    const { gate, outlet, root, watches, listing } = this.#deps;
    const episode = inEpisode(folder.watch);
    const wasUnconfirmed = unconfirmed(folder.listing);
    const hadWatch = handleOf(folder.watch) !== null;
    const opening = gate.open(folder, 'tracked', await watches.open(folder));
    if (opening.kind !== 'seen') return 'quiet';
    // The vault path was no folder when its watch was to be opened: lost there (every watch
    // closed, reported unless it was lost already); the tick goes no further.
    if (opening.value === 'lost') return 'stop';
    let look: Look<boolean>;
    try {
      look = gate.open(folder, 'tracked', await listing.refresh(folder, new Set()));
    } catch (error) {
      outlet.failPass(folder, error);
      // Its listing is not trusted until one gets through: the folder stays due, so the next
      // tick lists it again and reports the resume then.
      outlet.distrustListing(folder);
      // Watched again all the same: its events say what changes from now on (the report makes
      // the caller reconcile what this listing did not get to).
      if (folder.stamps && handleOf(folder.watch)) dropStamps(folder);
      // The vault folder of a found-again tick is still lost: what the tick opened is closed.
      if (root.afterRetryListing(folder, start, false, episode) === 'stop') return 'stop';
      return 'quiet';
    }
    const confirmed = look.kind === 'seen' && look.value;
    const vault = root.afterRetryListing(folder, start, confirmed, episode);
    if (vault === 'stop') return 'stop';
    if (!confirmed) return 'quiet';
    folder.reported.pass = false;
    const watched = handleOf(folder.watch) !== null;
    // Watched again: what was recorded has just been compared; from now on, events.
    if (watched && folder.stamps) dropStamps(folder);
    if (vault === 'resumed') return 'resumed';
    // A watch opened again in this tick, outside an episode; a folder that only had sub-folders
    // to try again was watched all along and does not count.
    return wasUnconfirmed || (watched && !hadWatch && !episode) ? 'resumed' : 'quiet';
  }
}

export interface PollDeps {
  pollMs: number;
  core: Pick<Core, 'closed' | 'track'>;
  outlet: Pick<Outlet, 'failPass' | 'resumed'>;
  gate: Gate;
  tree: Pick<Tree, 'rels' | 'get'>;
  root: Pick<VaultRoot, 'lost' | 'passMayStart'>;
  listing: Pick<Listing, 'refresh'>;
}

/** Polling mode: the poll timer and its pass. */
export class Poll {
  readonly #deps: PollDeps;
  #timer: NodeJS.Timeout | null = null;

  constructor(deps: PollDeps) {
    this.#deps = deps;
  }

  get armed(): boolean {
    return this.#timer !== null;
  }

  schedule(): void {
    const { core, pollMs } = this.#deps;
    if (core.closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      core.track(
        () => this.pass(),
        () => this.schedule(),
      );
    }, pollMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** One pass over every folder, parents first. It is also the retry: a pass stops as soon as the
   *  vault folder is lost, and the next one starts with it again, once an `lstat` shows a real
   *  folder at the vault path (as a retry tick does in events mode): until then nothing is listed
   *  there, so nothing is read through a link left at the vault's path. A pass that brings
   *  anything back (the lost vault folder found again, or a folder whose failed pass or listing
   *  was reported got through its listing) reports one `WATCH_RESUMED_CODE` error at its end, as
   *  a retry tick does. */
  async pass(): Promise<void> {
    const { core, outlet, gate, tree, root, listing } = this.#deps;
    const wasLost = root.lost;
    if (!(await root.passMayStart())) return;
    // The polling half of the found-again rule; events mode's is `VaultRoot.afterRetryListing`.
    let resumed = wasLost;
    for (const rel of tree.rels()) {
      if (core.closed) return;
      const folder = tree.get(rel);
      if (!folder) continue;
      const failed = folder.reported.pass || unconfirmed(folder.listing);
      // Only a pass that got through its listing, stamps and reconcile clears `reported.pass`.
      try {
        const refreshed = gate.open(folder, 'tracked', await listing.refresh(folder, new Set()));
        if (refreshed.kind === 'seen' && refreshed.value) {
          folder.reported.pass = false;
          if (failed) resumed = true;
        }
      } catch (error) {
        outlet.failPass(folder, error);
      }
      if (root.lost) return;
    }
    if (resumed) outlet.resumed();
  }
}
