/**
 * OS watches (events mode): opening one on a folder, and a watch that breaks.
 *
 * Owns: the function that opens a watch (`watchDir`; by default `fs.watch`, the one disk call this
 * module makes). A folder's handle and its watch-failure episode live in its `watch`, written here
 * only through the transitions of folder-watch-state.ts (and by `Tree` when it closes watches,
 * `Retry` when it counts a tick, `VaultRoot` when the vault folder's resume is reported). It also
 * writes a folder's `reported.entries`, through `Outlet.failEntry` (a file whose stamp a break's
 * job could not take).
 * May ask: the chain (a break is handled by a job), the gate and the folder reads, the
 * identities, the vault folder's rule (a vault path that is no folder is lost there), the
 * confirmation, the stamp helpers, to report, to arm the retry timer, and to queue an event.
 * Never: lists a folder; opens a watch on a path whose `lstat` shows something other than a
 * directory.
 */

import { watch as fsWatch } from 'node:fs';
import type { Confirm } from './folder-watch-confirm.ts';
import type { Chain, Outlet } from './folder-watch-core.ts';
import { isGone, notAFolder } from './folder-watch-helpers.ts';
import { type Gate, type Identity, type Reads, type Sealed, sealed } from './folder-watch-look.ts';
import type { RetryArm, VaultRoot } from './folder-watch-root.ts';
import {
  breakAbandoned,
  breakHandled,
  type DirWatchHandle,
  type Folder,
  handleOf,
  watchBroke,
  watchFailed,
  watchOpened,
} from './folder-watch-state.ts';
import { closeQuietly, recordStamps, type Tree } from './folder-watch-tree.ts';

export type WatchDir = (
  absDir: string,
  listener: (eventType: string, filename: string | null) => void,
) => DirWatchHandle;

/** The OS watch itself: `fs.watch` on one folder, not recursive, not keeping the process alive. */
export const defaultWatchDir: WatchDir = (absDir, listener) =>
  fsWatch(absDir, { persistent: false, recursive: false }, (eventType, filename) =>
    listener(eventType, filename === null ? null : String(filename)),
  );

/** What `open` did: a watch opened; it could not be opened; no folder at that path (a
 *  sub-folder: the listing that follows decides); the vault path is no folder, so the vault
 *  folder is lost (nothing below it may be read); or nothing to do (polling mode, closed, already
 *  watched, or no longer to be looked at). */
export type WatchOpening = 'opened' | 'failed' | 'absent' | 'lost' | 'skipped';

export interface WatchesDeps {
  events: boolean;
  watchDir: WatchDir;
  chain: Chain;
  outlet: Pick<Outlet, 'fail' | 'failEntry'>;
  gate: Gate;
  reads: Pick<Reads, 'self' | 'stampAll'>;
  identity: Pick<Identity, 'of'>;
  root: Pick<VaultRoot, 'noFolderAt'>;
  confirm: Pick<Confirm, 'confirm'>;
  tree: Pick<Tree, 'stamping'>;
  retry: Pick<RetryArm, 'arm'>;
  /** An event of the folder's watch. */
  onEvent(folder: Folder, filename: string | null, eventType: string): void;
}

export class Watches {
  readonly #deps: WatchesDeps;

  constructor(deps: WatchesDeps) {
    this.#deps = deps;
  }

  /**
   * Takes the folder's identity, THEN opens its watch, so a folder replaced in between shows up
   * as another identity at the confirmation after its listing. No watch is opened on a path whose
   * `lstat` does not show a directory (gone, a file, a link: a retry never opens one through a
   * link): the vault folder is then lost (`lost`: the caller reads nothing below it); any other
   * folder stays without a watch, the timer is armed, and the listing that follows decides what
   * it is (`absent`). An `lstat` that fails with another error leaves the identity unknown and
   * opens the watch. A watch that cannot be opened is reported once per episode
   * (`watchFailed`), not on every retry.
   */
  async open(folder: Folder): Promise<Sealed<WatchOpening>> {
    const { events, chain, gate, reads, identity, root, retry } = this.#deps;
    if (!events || chain.closed || handleOf(folder.watch)) return sealed('skipped');
    const look = gate.open(folder, 'self', await reads.self(folder));
    if (look.kind === 'off') return sealed('skipped');
    let notThere: unknown = null;
    if (look.kind === 'seen') {
      folder.identity = identity.of(look.value);
      if (!look.value.isDirectory()) notThere = notAFolder();
    } else {
      folder.identity = null;
      if (isGone(look.error)) notThere = look.error;
    }
    if (notThere !== null) {
      if (root.noFolderAt(folder, notThere)) return sealed('lost');
      retry.arm(); // still without a watch: the listing that follows decides what it is
      return sealed('absent');
    }
    try {
      const handle = this.#deps.watchDir(folder.abs, (eventType, filename) =>
        this.#deps.onEvent(folder, filename, eventType),
      );
      handle.on('error', (error) => this.#onHandleError(folder, handle, error));
      folder.watch = watchOpened(folder.watch, handle);
      return sealed('opened');
    } catch (error) {
      const step = watchFailed(folder.watch);
      folder.watch = step.watch;
      if (step.report) this.#deps.outlet.fail(error);
      retry.arm();
      return sealed('failed');
    }
  }

  /** A watch reported an error: it is closed at once (`watchBroke`), and a job handles the break
   *  (`#handleBreak`). */
  #onHandleError(folder: Folder, handle: DirWatchHandle, error: unknown): void {
    const { chain, gate, retry } = this.#deps;
    if (chain.closed || handleOf(folder.watch) !== handle) return;
    closeQuietly(handle);
    folder.watch = watchBroke(folder.watch);
    chain.run(async () => {
      let outcome: 'handled' | 'abandoned' | 'threw' = 'threw';
      try {
        outcome = (await this.#handleBreak(folder, error)) ? 'handled' : 'abandoned';
      } finally {
        // Ended before its report, or threw (the chain reports what it threw): the folder is
        // left without a watch, never `broken`. After a throw nothing else has armed the timer
        // that tries it again.
        if (outcome !== 'handled') folder.watch = breakAbandoned(folder.watch);
        if (outcome === 'threw' && gate.check(folder, 'below')) retry.arm();
      }
    });
  }

  /** The job of a break: takes the stamps (without a watch the folder is compared by them, so an
   *  edit from here on shows at the next tick), confirms the folder, and opens the episode,
   *  reporting the break once per episode, and each file whose stamp could not be taken once; when
   *  the confirmation failed too, its own report stands for it. False when it ended before that:
   *  the folder was dropped, or the vault folder lost or replaced, which deals with it. */
  async #handleBreak(folder: Folder, error: unknown): Promise<boolean> {
    const { gate, reads, tree, confirm, outlet, retry } = this.#deps;
    if (!gate.check(folder, 'below')) return false;
    const names = [...folder.files];
    const stamped = gate.open(
      folder,
      'below',
      await (tree.stamping(folder) ? reads.stampAll(folder, names) : sealed(null)),
    );
    if (stamped.kind !== 'seen') return false;
    const confirmed = gate.open(folder, 'tracked', await confirm.confirm(folder));
    if (confirmed.kind !== 'seen' || confirmed.value === 'handled') return false;
    if (confirmed.value === 'real' && stamped.value) {
      recordStamps(folder, stamped.value);
      // A file whose stamp could not be taken is reported once (and counts as changed when a
      // listing finds it again: there is no stamp to compare it with).
      for (const [name, probe] of stamped.value) {
        if (probe.state === 'error' && folder.files.has(name)) {
          outlet.failEntry(folder, name, probe.error);
        }
      }
    }
    const step = breakHandled(folder.watch, confirmed.value === 'real');
    folder.watch = step.watch;
    if (step.report) outlet.fail(error);
    retry.arm();
    return true;
  }
}
