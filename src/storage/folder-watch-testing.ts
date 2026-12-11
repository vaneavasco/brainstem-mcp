/**
 * The watcher as its tests see it: one read-only view of its state, and four calls that act: the
 * three things a test does by hand that otherwise wait on a timer (`fireRetry`, `firePathCheck`,
 * `pass`), and a wait for the job chain to run out (`drained`).
 *
 * Owns: the map from a watcher to its view. Only `folder-watch.ts` calls `register`;
 * `tests/storage/folder-watch-seam.test.ts` fails if any other source file imports this module.
 * Never: a view changes nothing a watcher decides with, except through the three calls that act,
 * each of which does what a timer's callback, or a pass run off the chain, does; `drained` only
 * waits.
 */
import type { FolderWatcher } from './folder-watch.ts';
import type { ListingState, Reported, WatchState } from './folder-watch-state.ts';
import type { WatchStats } from './types.ts';

/** One tracked folder, as recorded; live, not a copy. */
export interface FolderView {
  readonly rel: string;
  readonly watch: WatchState;
  readonly identity: string | null;
  readonly listing: ListingState;
  readonly files: ReadonlySet<string>;
  readonly stamps: ReadonlyMap<string, string> | null;
  readonly subs: ReadonlySet<string>;
  readonly subsToRetry: ReadonlySet<string>;
  readonly reported: Readonly<Reported>;
}

export interface WatcherTestView {
  readonly closed: boolean;
  readonly mode: WatchStats['mode'];
  readonly settleTicks: number;
  readonly rootLost: boolean;
  readonly identityOff: boolean;
  /** Jobs and polling passes started and not yet over. */
  readonly active: number;
  /** Folders with events waiting for the next flush. */
  readonly queued: readonly string[];
  readonly flushArmed: boolean;
  readonly flushing: boolean;
  readonly retryArmed: boolean;
  /** The delay the retry timer was armed with; null when it is not armed. */
  readonly retryDelay: number | null;
  readonly pollArmed: boolean;
  /** Events mode: the timer of the vault path check is armed. */
  readonly pathCheckArmed: boolean;
  readonly folders: ReadonlyMap<string, FolderView>;
  /** Does now what the retry timer does when it fires (clearing it, if armed): one tick, queued
   *  on the job chain. */
  fireRetry(): void;
  /** Does now what the timer of the vault path check does when it fires (clearing it):
   *  one vault path check, queued on the job chain. */
  firePathCheck(): void;
  /** One polling pass, off the job chain, as the poll timer runs it. */
  pass(): Promise<void>;
  /** Settles when every job on the chain now has run out (also after `close()`). */
  drained(): Promise<void>;
}

const views = new WeakMap<FolderWatcher, WatcherTestView>();

export function register(watcher: FolderWatcher, view: WatcherTestView): void {
  views.set(watcher, view);
}

export function testView(watcher: FolderWatcher): WatcherTestView {
  const view = views.get(watcher);
  if (!view) throw new Error('not a FolderWatcher');
  return view;
}
