/**
 * Events mode: the events of the OS watches, the coalescing delay, and the flush that answers
 * them. A flush lists a folder, except when all of its events since the last flush were of the
 * `change` type and named known entries: those names are `lstat`ed instead (`#flushKnown`). A
 * `rename` event is always answered by a listing.
 *
 * Owns: the queue of events per folder, the flush timer, and `flushing` (a flush job is queued or
 * running; the timer is not armed meanwhile, so at most one flush job is ever on the chain). It
 * writes a folder's `reported.entries` (a name its `lstat` found again).
 * May ask: the chain, the gate and the folder reads, the tracked folders, the confirmation, the
 * listing (a refresh, a replaced sub-folder, a forgotten file), whether the vault folder is lost
 * (a flush is skipped then: the retry tick lists everything once it is back), and to report.
 * Never: takes a new name from an event; reads anything while the vault folder is lost.
 */

import type { Confirm } from './folder-watch-confirm.ts';
import type { Chain, Outlet } from './folder-watch-core.ts';
import type { Kind } from './folder-watch-helpers.ts';
import { childRel, isWatchIgnoredPath } from './folder-watch-helpers.ts';
import type { Listing } from './folder-watch-listing.ts';
import type { Gate, Probe, Reads } from './folder-watch-look.ts';
import type { VaultRoot } from './folder-watch-root.ts';
import { type Folder, unconfirmed } from './folder-watch-state.ts';
import type { Tree } from './folder-watch-tree.ts';

/** What the events of one folder since its last flush said: the names they gave (null: an event
 *  without one), and whether any was not of the `change` type (`rename`, or another), which only
 *  a listing can answer. */
interface Queued {
  names: Set<string | null>;
  rename: boolean;
}

export interface FlushDeps {
  coalesceMs: number;
  chain: Chain;
  outlet: Pick<Outlet, 'emit' | 'fail' | 'failEntry' | 'resumed'>;
  gate: Gate;
  reads: Pick<Reads, 'probe'>;
  tree: Pick<Tree, 'get' | 'drop'>;
  confirm: Pick<Confirm, 'confirm'>;
  listing: Pick<Listing, 'refresh' | 'dropIfReplaced' | 'forgetFile'>;
  root: Pick<VaultRoot, 'lost'>;
}

export class Flush {
  readonly #deps: FlushDeps;
  readonly #queue = new Map<string, Queued>();
  #timer: NodeJS.Timeout | null = null;
  #flushing = false;

  constructor(deps: FlushDeps) {
    this.#deps = deps;
  }

  /** What the test view shows. */
  get queued(): string[] {
    return [...this.#queue.keys()];
  }

  get armed(): boolean {
    return this.#timer !== null;
  }

  get flushing(): boolean {
    return this.#flushing;
  }

  /** An event of `folder`'s watch. `eventType` as the OS gave it: `change` (a file's content or
   *  metadata) or `rename` (an entry added, removed or renamed; also anything else). */
  enqueue(folder: Folder, filename: string | null, eventType: string): void {
    if (this.#deps.chain.closed) return;
    if (filename !== null && isWatchIgnoredPath(childRel(folder.rel, filename))) return;
    let queued = this.#queue.get(folder.rel);
    if (!queued) {
      queued = { names: new Set(), rename: false };
      this.#queue.set(folder.rel, queued);
    }
    queued.names.add(filename);
    if (eventType !== 'change') queued.rename = true;
    this.#arm();
  }

  /** Events wait in the queue or for the timer (`whenIdle()` waits for them). */
  pending(): boolean {
    return this.#timer !== null || this.#queue.size > 0;
  }

  /** After a job: events that came meanwhile get their flush. */
  afterJob(): void {
    if (this.#queue.size > 0) this.#arm();
  }

  /** `close()`: the timer cleared, the queue dropped. */
  stop(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#queue.clear();
  }

  #arm(): void {
    if (this.#deps.chain.closed || this.#timer || this.#flushing || this.#queue.size === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const batch = [...this.#queue].sort(([a], [b]) => (a < b ? -1 : 1));
      this.#queue.clear();
      this.#flushing = true;
      this.#deps.chain.run(
        () => this.#flush(batch),
        () => {
          this.#flushing = false;
        },
      );
    }, this.#deps.coalesceMs);
    this.#timer.unref();
  }

  async #flush(batch: [string, Queued][]): Promise<void> {
    const { chain, root, tree, outlet } = this.#deps;
    let recovered = false;
    for (const [rel, queued] of batch) {
      if (chain.closed || root.lost) return;
      const folder = tree.get(rel);
      if (!folder) continue;
      try {
        if (await this.#flushFolder(folder, queued)) recovered = true;
      } catch (error) {
        outlet.fail(error);
      }
    }
    // A listing that failed (and was reported) works again: events named in the meantime went to
    // listings that failed, so the caller reconciles, as after a retry tick that brings a folder
    // back. One report for the whole batch.
    if (recovered && !chain.closed && !root.lost) outlet.resumed();
  }

  /**
   * Only `change` events whose names are all known take the `lstat` route. A `rename` event goes
   * through a listing whatever it names: a rename can be reported with the old name alone, and on
   * a disk that ignores letter case the old name still answers `lstat`, so only a listing shows
   * what is there now. So does a folder whose last listing was not used (what is known may be
   * stale), and an event without a name or with a name not known. True when a folder whose
   * listing had failed was listed and confirmed again.
   */
  async #flushFolder(folder: Folder, queued: Queued): Promise<boolean> {
    const { gate, listing, outlet } = this.#deps;
    const names = queued.names;
    // Unconfirmed before this flush: a confirmed listing now is a recovery (the caller is told).
    const was = unconfirmed(folder.listing);
    const allKnown =
      !was &&
      !queued.rename &&
      [...names].every((n) => n !== null && (folder.files.has(n) || folder.subs.has(n)));
    if (allKnown && (await this.#flushKnown(folder, names as Set<string>))) return false;
    try {
      const refreshed = gate.open(folder, 'tracked', await listing.refresh(folder, names));
      return refreshed.kind === 'seen' && refreshed.value && was;
    } finally {
      if (names.has(null)) {
        outlet.fail(
          new Error(
            'A change arrived without a file name; events mode cannot compare sizes and dates, so the caller should reconcile.',
          ),
        );
      }
    }
  }

  /** The `lstat` route: every queued name is known and every event was of the `change` type.
   *  True when the flush is done; false when what the `lstat`s found takes a listing to decide
   *  (a name now of the other kind, a known sub-folder replaced). */
  async #flushKnown(folder: Folder, names: Set<string>): Promise<boolean> {
    const { gate, reads, confirm, listing, tree, outlet } = this.#deps;
    const probes = new Map<string, Probe>();
    for (const name of names) {
      const probe = gate.open(folder, 'below', await reads.probe(folder, name));
      if (probe.kind !== 'seen') return true;
      probes.set(name, probe.value);
    }
    // Every `lstat` above went through the folder: confirm it before anything found is used.
    const confirmed = gate.open(folder, 'tracked', await confirm.confirm(folder));
    if (confirmed.kind !== 'seen' || confirmed.value !== 'real') return true;
    const kinds = new Map<string, Kind | null>();
    let relist = false;
    for (const [name, probe] of probes) {
      if (probe.state === 'error') {
        // Any other error concerns this name only: report it once, leave its state, go on.
        outlet.failEntry(folder, name, probe.error);
        continue;
      }
      if (probe.state === 'found') folder.reported.entries.delete(name);
      kinds.set(name, probe.state === 'found' ? probe.kind : null);
      // A known sub-folder replaced by another of the same name: the listing adds the new one.
      if (probe.state === 'found' && probe.kind === 'dir' && folder.subs.has(name)) {
        const dropped = gate.open(
          folder,
          'below',
          await listing.dropIfReplaced(folder, name, probe.identity),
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
        if (kind === 'file') outlet.emit('update', rel);
        else listing.forgetFile(folder, name);
      } else if (kind !== 'dir') {
        tree.drop(rel);
      }
    }
    return true;
  }
}
