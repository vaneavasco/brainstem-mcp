/**
 * The state of one folder the watcher tracks (`Folder`), in types whose shape rules out what the
 * watcher's invariants forbid, and the pure transitions of its watch: each takes the current state
 * and an event and returns the next state and what must be reported. No other module of the
 * watcher assigns a watch state itself; each calls a transition and stores what it returns, then
 * acts on the report (it holds the error to report and the handle to close).
 *
 * The episode rules, which `tests/storage/folder-watch-state.test.ts` lays out as a table:
 * - A watch that cannot be opened, or breaks, opens an episode; its failure is reported once,
 *   when the episode opens.
 * - Within an episode every further break and failed opening is silent, and sets back the count
 *   of ticks the watch held.
 * - The first retry tick that finds the watch opened again alive reports the resume (once per
 *   episode); `settleTicks` such ticks in a row end the episode, and the folder is simply watched.
 */

/** The part of fs.FSWatcher the watcher uses. */
export interface DirWatchHandle {
  on(event: 'error', listener: (error: unknown) => void): unknown;
  close(): void;
}

/**
 * A folder's OS watch. A handle exists only in the states that have a live watch (`live`,
 * `back`), and the tick count and the resume mark only within an episode (`down`, `back`): the
 * old invariants "failed exactly when there is no handle", "held only within an episode, with a
 * live watch" and "resumed only within an episode" hold by construction.
 */
export type WatchState =
  /** Polling mode: no OS watch is kept, and none is missing. */
  | { readonly kind: 'polled' }
  /** No watch and no open episode: not opened yet, its path was not a directory when it was
   *  due, or every watch was closed (a lost or replaced vault folder) outside an episode. */
  | { readonly kind: 'none' }
  /** Its watch broke outside an episode, and the job that handles the break (it takes the
   *  stamps, confirms the folder and reports the failure) has not run yet. Every decision treats
   *  it as `none`; the job ends it, so the watcher is never idle with a folder in it. */
  | { readonly kind: 'broken' }
  /** Watching; no episode. */
  | { readonly kind: 'live'; readonly handle: DirWatchHandle }
  /** An episode is open (its failure was reported) and there is no watch. `resumed`: the
   *  episode's resume has been reported already (the watch held once and broke again). */
  | { readonly kind: 'down'; readonly resumed: boolean }
  /** An episode is open and its watch was opened again: on `held` retry ticks in a row it was
   *  found alive since it was opened. `held` is above 0 only once `resumed` is set (the first
   *  such tick reports the resume), and below `settleTicks`. */
  | {
      readonly kind: 'back';
      readonly handle: DirWatchHandle;
      readonly held: number;
      readonly resumed: boolean;
    };

/** What a transition asks the watcher to report: the folder's watch failure (once per
 *  episode), its resume (once per episode), or nothing. */
export type WatchReport = 'failure' | 'resume' | null;

export interface WatchStep {
  readonly watch: WatchState;
  readonly report: WatchReport;
}

const none: WatchState = { kind: 'none' };

/** The live handle of `watch`, if it has one. */
export function handleOf(watch: WatchState): DirWatchHandle | null {
  return watch.kind === 'live' || watch.kind === 'back' ? watch.handle : null;
}

/** Events mode: the folder has no live OS watch (it counts in `failed`, is due, and is compared
 *  by stamps). Never in polling mode. */
export function watchMissing(watch: WatchState): boolean {
  return watch.kind === 'none' || watch.kind === 'broken' || watch.kind === 'down';
}

/** A watch-failure episode is open. */
export function inEpisode(watch: WatchState): boolean {
  return watch.kind === 'down' || watch.kind === 'back';
}

/** A watch was opened on the folder. */
export function watchOpened(watch: WatchState, handle: DirWatchHandle): WatchState {
  switch (watch.kind) {
    case 'polled':
      return watch;
    case 'down':
    case 'back':
      return { kind: 'back', handle, held: 0, resumed: watch.resumed };
    default:
      return { kind: 'live', handle };
  }
}

/** A watch could not be opened on the folder. Outside an episode this opens one and reports
 *  the failure; within one it is silent. */
export function watchFailed(watch: WatchState): WatchStep {
  switch (watch.kind) {
    case 'polled':
    case 'down':
      return { watch, report: null };
    case 'back':
      return { watch: { kind: 'down', resumed: watch.resumed }, report: null };
    default:
      return { watch: { kind: 'down', resumed: false }, report: 'failure' };
  }
}

/** The folder's watch reported an error: it is closed now, at once. Outside an episode the job
 *  that handles the break is still to run (`broken`); within one the break is silent and what
 *  the episode counted starts again. */
export function watchBroke(watch: WatchState): WatchState {
  switch (watch.kind) {
    case 'live':
      return { kind: 'broken' };
    case 'back':
      return { kind: 'down', resumed: watch.resumed };
    default:
      return watch;
  }
}

/** The job that handles a break got as far as deciding its report. `confirmed`: the folder was
 *  confirmed, so the break itself is reported (an episode opens with its failure); otherwise the
 *  confirmation's own failure report stands for it and the episode opens silently. Within an
 *  episode nothing changes. */
export function breakHandled(watch: WatchState, confirmed: boolean): WatchStep {
  switch (watch.kind) {
    case 'none':
    case 'broken':
      return { watch: { kind: 'down', resumed: false }, report: confirmed ? 'failure' : null };
    case 'live':
      // Opened again (by a tick that ran before this job) before the break was handled.
      return {
        watch: { kind: 'back', handle: watch.handle, held: 0, resumed: false },
        report: confirmed ? 'failure' : null,
      };
    default:
      return { watch, report: null };
  }
}

/** The job that handles a break ended before its report: the folder was dropped, or the vault
 *  folder lost or replaced, which deals with it. */
export function breakAbandoned(watch: WatchState): WatchState {
  return watch.kind === 'broken' ? none : watch;
}

/** Every watch was closed (the vault folder lost, found replaced, or still not usable). Like a
 *  break, without a report of its own: an episode stays open and its count starts again. */
export function allClosed(watch: WatchState): WatchState {
  switch (watch.kind) {
    case 'live':
    case 'broken':
      return none;
    case 'back':
      return { kind: 'down', resumed: watch.resumed };
    default:
      return watch;
  }
}

/** A retry tick found the episode's watch, opened again, alive. The first such tick reports the
 *  resume; `settleTicks` of them in a row end the episode. */
export function aliveTick(watch: WatchState, settleTicks: number): WatchStep {
  if (watch.kind !== 'back') return { watch, report: null };
  const held = watch.held + 1;
  const report: WatchReport = watch.resumed ? null : 'resume';
  if (held >= settleTicks) return { watch: { kind: 'live', handle: watch.handle }, report };
  return { watch: { kind: 'back', handle: watch.handle, held, resumed: true }, report };
}

/** Within an episode, its resume was reported by other means (the vault folder found again). */
export function resumeReported(watch: WatchState): WatchState {
  switch (watch.kind) {
    case 'down':
      return { kind: 'down', resumed: true };
    case 'back':
      return { ...watch, resumed: true };
    default:
      return watch;
  }
}

/**
 * One tracked folder. Its state, and the watcher's own, obey these invariants whenever the
 * watcher is open and idle (`whenIdle()` has resolved); `tests/storage/folder-watch-invariants.ts`
 * checks every one of them each time a fake-watch scenario waits for the watcher to be idle.
 * What the types already rule out is not listed (see `WatchState`; a stamp of a folder that is
 * not compared by stamps has no place to be).
 *
 * The watcher:
 * - W1. Nothing is queued or pending (`Flush`): no event queued, no flush timer, no flush running.
 * - W2. Polling mode: no retry timer and no vault path check timer; every folder's watch is
 *   `polled`, and every known file has a stamp. Events mode: no folder's watch is `polled`.
 * - W3. Events mode: while the vault folder is lost (`VaultRoot.lost`), or any folder is due
 *   (`due`: its watch missing, its last listing unconfirmed, an untracked sub-folder to try
 *   again, or an episode open), the retry timer is armed. Not the converse: it may stay armed for
 *   one tick after the last folder that was due has been dropped.
 * - W4. Events mode, the vault folder lost: no folder has a live watch.
 * - W5. Identities switched off (`Identity.off`): no folder has an `identity`.
 * - W6. The tree is whole: the root is tracked; every other folder's parent is tracked and has
 *   its name in `subs`; every name in a `subs` is a tracked folder.
 * - W7. Events mode: the timer of the vault path check is armed (`Retry.pathCheckLater`; the
 *   check runs once per retry period whether or not anything is due). So an open watcher in
 *   events mode always holds one timer; it does not keep the process alive, and `close()` clears
 *   it.
 *
 * A folder, events mode:
 * - F1. Its watch is not `broken`: the job that handles a break always ends that state.
 * - F2. A `back` watch has held fewer than `settleTicks` ticks, and above 0 only once `resumed`.
 * - F3. Every stamp is of a known file (`stamps` has no name `files` lacks).
 * - F4. `stamps` kept with a live watch only while its listing is unconfirmed: the tick that
 *   opened the watch again could not use its listing, so the folder is due, and the next
 *   confirmed listing of it (a tick's, or a flush's if one comes first) compares and drops the
 *   stamps.
 * - F5. A folder other than the root that was never listed (`listedOnce`) knows no files and no
 *   sub-folders (the root keeps what it knew when it is found replaced).
 *
 * `stats().failed` counts the folders whose watch is missing, whose listing is unconfirmed, or
 * that hold an untracked sub-folder to try again (all of them while the vault folder is lost), so
 * by W3 a count above 0 in events mode means the retry timer is armed.
 */
export interface Folder {
  /** Vault-relative, forward slashes; '' for the root. */
  rel: string;
  abs: string;
  /** Its OS watch, and its watch-failure episode (`WatchState`). Assigned only from what a
   *  transition of this module returns. */
  watch: WatchState;
  /** Events mode: `dev:ino` of the folder at this path, taken before its watch was opened, so a
   *  later confirmation that finds another one knows the watch is on a folder that was replaced.
   *  A staleness check, not a security control. Null in polling mode (every pass lists and
   *  compares), on a disk without file numbers or without stable ones (`Identity.off`), and when
   *  that `lstat` failed with an error other than gone (the first confirmed listing takes it). */
  identity: string | null;
  /** Where its listings stand (`ListingState`). Assigned only from what a transition of this
   *  module returns. */
  listing: ListingState;
  /** Its regular files, by name. */
  files: Set<string>;
  /** The stamps (size and modification time) of its files, when the folder is compared by them;
   *  null when it is not. Polling mode: always kept. Events mode: kept from the moment the
   *  folder has no watch (its first listing without one, or the job that handles a break) until
   *  its watch is open again and a confirmed listing has compared them, the reopening tick's or
   *  a flush's (`dropStamps`); with a watch, its events say what changed. A known file without
   *  an entry has no stamp recorded yet: its next stamped listing records one without comparing.
   */
  stamps: Map<string, string> | null;
  subs: Set<string>;
  /** Events mode: names its listing shows as folders that were dropped during their own first
   *  listing (they answered gone, or were found replaced, before a listing of theirs was ever
   *  confirmed). Each is reported once when it is remembered; while one of them is not tracked
   *  (`retriesSubs`) the folder is due and counts in `failed`, and each retry tick lists this
   *  folder again, which tries it again (never at once: a name that can never be opened costs
   *  one listing per retry period). One tracked again, before a listing of it is confirmed,
   *  counts and is retried as itself; it starts inside the watch-failure episode the name's
   *  report opened (`startingWatch`), so a watch that cannot be opened is not reported again. A
   *  name is forgotten when its folder is added and confirmed, or when this folder's listing no
   *  longer shows it as a folder. */
  subsToRetry: Set<string>;
  /** Which of this folder's other failures have been reported (a failed listing is its `listing`
   *  itself, a failed watch is its `watch` episode): each is reported once, when it starts, not
   *  on every pass while it lasts. Dropping the folder drops them. */
  reported: Reported;
}

/** The failures of one folder that have been reported, by kind. */
export interface Reported {
  /** A polling pass or a retry tick threw while it brought this folder in line (an error of the
   *  reconcile, not of the disk). Cleared when one gets through. */
  pass: boolean;
  /** Names in this folder whose last `lstat` failed with an error other than gone. A name is
   *  cleared when an `lstat` of it works again, when it is deleted, or when a listing of this
   *  folder no longer has it. */
  entries: Set<string>;
}

/** Events mode: what a retry tick has to look at: no watch, an unused listing, or an open
 *  watch-failure episode. */
export function due(folder: Folder): boolean {
  return countsAsFailed(folder) || inEpisode(folder.watch);
}

/** Counts in `stats().failed` (outside a lost root, when every folder does): no watch, an
 *  unconfirmed listing, or an untracked sub-folder to try again. */
export function countsAsFailed(folder: Folder): boolean {
  return watchMissing(folder.watch) || unconfirmed(folder.listing) || retriesSubs(folder);
}

/** The folder remembers a sub-folder to try again that is not tracked now (`subsToRetry`): its
 *  next listing is what tries it. A remembered name that is tracked again, its first listing not
 *  confirmed yet, is that folder's own failure: it counts and is retried by itself, and the name
 *  is kept only so that it is not reported again if the folder is dropped once more. */
export function retriesSubs(folder: Folder): boolean {
  for (const name of folder.subsToRetry) if (!folder.subs.has(name)) return true;
  return false;
}

/** The watch state a folder starts in: `polled` in polling mode; `none` in events mode, except
 *  for a folder added back under a name its parent remembers (`subsToRetry`), whose report stands
 *  for an open episode: it starts `down`, so a watch that cannot be opened is not reported again
 *  at every retry, and once its watch opens and holds, one resume is reported. The side effect:
 *  for `settleTicks` ticks after a remembered sub-folder returns, a break of its watch is not
 *  reported; its resume is (every reported failure is followed by exactly one resume). */
export function startingWatch(eventsMode: boolean, remembered: boolean): WatchState {
  if (!eventsMode) return { kind: 'polled' };
  return remembered ? { kind: 'down', resumed: false } : none;
}

/** A folder just added at `rel`: nothing listed, no watch yet (`startingWatch`). */
export function newFolder(
  rel: string,
  abs: string,
  opts: { eventsMode: boolean; remembered: boolean },
): Folder {
  const { eventsMode, remembered } = opts;
  return {
    rel,
    abs,
    watch: startingWatch(eventsMode, remembered),
    identity: null,
    listing: 'unlisted',
    files: new Set(),
    stamps: eventsMode ? null : new Map(),
    subs: new Set(),
    subsToRetry: new Set(),
    reported: { pass: false, entries: new Set() },
  };
}

/**
 * Where a folder's listings stand. Both modes.
 * - `unlisted`: no listing of it has been confirmed, and none failed: a folder just added, or
 *   the vault folder found replaced (the folder there now has not been listed yet).
 * - `unlistedFailed`: no listing confirmed, and the last one failed or could not be confirmed;
 *   nothing is recorded for it.
 * - `current`: its last listing was confirmed.
 * - `stale`: confirmed before, but its last listing failed or could not be confirmed: what is
 *   recorded for it may be out of date.
 * The two failed states are "unconfirmed": the folder counts in `failed`, is due, and the
 * failure was reported when it began. Only a folder that had a confirmed listing (`current`,
 * `stale`), once dropped or replaced, has its parent listed again or, for the vault folder, the
 * whole tree retried at once: one confirmed listing buys at most one, so a folder that can never
 * be listed costs nothing more.
 */
export type ListingState = 'unlisted' | 'unlistedFailed' | 'current' | 'stale';

/** The last listing failed or could not be confirmed. */
export function unconfirmed(listing: ListingState): boolean {
  return listing === 'unlistedFailed' || listing === 'stale';
}

/** A listing of it was confirmed once (for the vault folder: since it was last found replaced). */
export function listedOnce(listing: ListingState): boolean {
  return listing === 'current' || listing === 'stale';
}

/** A listing of the folder was confirmed. */
export function listingConfirmed(_listing: ListingState): ListingState {
  return 'current';
}

/** A listing of the folder, or the confirmation after it, failed. Reported when the failure
 *  begins, not on every attempt while it lasts. */
export function listingFailed(listing: ListingState): {
  listing: ListingState;
  report: boolean;
} {
  switch (listing) {
    case 'unlisted':
      return { listing: 'unlistedFailed', report: true };
    case 'current':
      return { listing: 'stale', report: true };
    default:
      return { listing, report: false };
  }
}

/** The vault folder was found replaced: the folder at its path now has not been listed, whatever
 *  was confirmed of the one before. */
export function vaultFolderReplaced(listing: ListingState): ListingState {
  switch (listing) {
    case 'current':
      return 'unlisted';
    case 'stale':
      return 'unlistedFailed';
    default:
      return listing;
  }
}
