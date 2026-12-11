import { type FolderWatcher, isWatchIgnoredPath } from '../../src/storage/folder-watch.ts';
import type { Folder, WatchState } from '../../src/storage/folder-watch-state.ts';

/** The watcher's private state the invariants are about, read the way the watcher tests read
 *  it. The folder's own type is the state module's; its watch states are read here by `kind`,
 *  not through that module's helpers, so a mistake there cannot hide from this check. */
interface WatcherState {
  closed: boolean;
  pollMs: number | null;
  settleTicks: number;
  folders: Map<string, Folder>;
  queue: Map<string, unknown>;
  flushTimer: unknown;
  flushing: boolean;
  retryTimer: unknown;
  rootLost: boolean;
  identityOff: boolean;
}

const parentOf = (rel: string): [string, string] => {
  const slash = rel.lastIndexOf('/');
  return slash < 0 ? ['', rel] : [rel.slice(0, slash), rel.slice(slash + 1)];
};

const liveHandle = (watch: WatchState): unknown =>
  watch.kind === 'live' || watch.kind === 'back' ? watch.handle : null;
const missing = (watch: WatchState): boolean =>
  watch.kind === 'none' || watch.kind === 'broken' || watch.kind === 'down';
const episode = (watch: WatchState): boolean => watch.kind === 'down' || watch.kind === 'back';
const unconfirmed = (f: Folder): boolean => f.listing === 'unlistedFailed' || f.listing === 'stale';
/** Counts in `failed`: no watch, an unconfirmed listing, or a sub-folder to try again that is
 *  not tracked now (a tracked one counts as itself). */
const failing = (f: Folder): boolean =>
  missing(f.watch) || unconfirmed(f) || [...f.subsToRetry].some((name) => !f.subs.has(name));

/** What a fake `watchDir` counted, per vault-relative folder path: watches opened and closed. */
export interface WatchCounts {
  opens: Map<string, number>;
  closes: Map<string, number>;
}

/**
 * The invariants listed at `Folder` in `src/storage/folder-watch-state.ts` that `watcher` breaks
 * right now, one line each (empty: none), and three more checked here only:
 * - P1. No tracked folder and no known file has a path the watcher ignores (`isWatchIgnoredPath`:
 *   a dot name at any depth, the reserved name at the root).
 * - P2. With the fake watch's `counts`: for every path, the watches opened minus those closed is
 *   1 exactly when that folder is tracked with a live watch, else 0 (no watch handle leaks).
 * - P3. `stats().failed` is what the state says: every folder while `rootLost`, else the folders
 *   whose watch is missing, whose listing is unconfirmed, or that hold an untracked sub-folder to
 *   try again.
 * What the state's types rule out (a handle without a live watch, a tick count or a resume mark
 * outside an episode) is not checked: it cannot be written down. Call this only while the watcher
 * is open and idle.
 */
export function invariantViolations(watcher: FolderWatcher, counts?: WatchCounts): string[] {
  const w = watcher as unknown as WatcherState;
  const out: string[] = [];
  const bad = (rule: string, detail: string) => out.push(`${rule}: ${detail}`);
  const events = w.pollMs === null;
  const folders = [...w.folders.values()];

  // W1
  if (w.queue.size > 0) bad('W1', `queue holds ${[...w.queue.keys()].join(', ')}`);
  if (w.flushTimer !== null) bad('W1', 'a flush timer is armed');
  if (w.flushing) bad('W1', '`flushing` is set');
  // W2
  if (!events) {
    if (w.retryTimer !== null) bad('W2', 'a retry timer is armed in polling mode');
    for (const f of folders) {
      if (f.watch.kind !== 'polled') bad('W2', `"${f.rel}" has watch state in polling mode`);
      for (const name of f.files) {
        if (!f.stamps?.has(name)) bad('W2', `"${f.rel}/${name}" has no stamp in polling mode`);
      }
    }
  } else {
    for (const f of folders) if (f.watch.kind === 'polled') bad('W2', `"${f.rel}" is polled`);
  }
  // W3
  if (events) {
    // A parent holding an untracked sub-folder to try again is due as well.
    const due = folders.filter((f) => failing(f) || episode(f.watch));
    if ((w.rootLost || due.length > 0) && w.retryTimer === null) {
      bad('W3', `no retry timer, with ${w.rootLost ? 'the root lost' : `"${due[0]?.rel}" due`}`);
    }
  }
  // W4
  if (events && w.rootLost) {
    for (const f of folders) if (liveHandle(f.watch)) bad('W4', `"${f.rel}" is watched, root lost`);
  }
  // W5
  if (w.identityOff) {
    for (const f of folders) if (f.identity !== null) bad('W5', `"${f.rel}" has an identity`);
  }
  // W6
  if (!w.folders.has('')) bad('W6', 'the root is not tracked');
  for (const f of folders) {
    if (f.rel !== '') {
      const [parentRel, name] = parentOf(f.rel);
      if (!w.folders.get(parentRel)?.subs.has(name)) bad('W6', `"${f.rel}" is not in its parent`);
    }
    for (const name of f.subs) {
      const rel = f.rel === '' ? name : `${f.rel}/${name}`;
      if (!w.folders.has(rel)) bad('W6', `"${rel}" is in "${f.rel}"'s subs, not tracked`);
    }
  }
  // P1
  for (const f of folders) {
    if (f.rel !== '' && isWatchIgnoredPath(f.rel)) bad('P1', `"${f.rel}" is tracked, ignored`);
    for (const name of f.files) {
      const rel = f.rel === '' ? name : `${f.rel}/${name}`;
      if (isWatchIgnoredPath(rel)) bad('P1', `"${rel}" is known, ignored`);
    }
  }
  // P2
  if (counts) {
    const paths = new Set([...counts.opens.keys(), ...counts.closes.keys()]);
    for (const rel of paths) {
      const live = (counts.opens.get(rel) ?? 0) - (counts.closes.get(rel) ?? 0);
      const folder = w.folders.get(rel);
      const want = folder && liveHandle(folder.watch) ? 1 : 0;
      if (live !== want) bad('P2', `"${rel}": ${live} watch(es) open, ${want} expected`);
    }
  }
  // P3
  const failed = w.rootLost ? folders.length : folders.filter(failing).length;
  if (watcher.stats().failed !== failed) {
    bad('P3', `stats().failed is ${watcher.stats().failed}, the state says ${failed}`);
  }
  if (!events) return out;
  for (const f of folders) {
    // F1
    if (f.watch.kind === 'broken') bad('F1', `"${f.rel}" is still broken`);
    // F2
    if (f.watch.kind === 'back') {
      const { held, resumed } = f.watch;
      if (held >= w.settleTicks || (held > 0 && !resumed)) {
        bad('F2', `"${f.rel}": held ${held}, resumed ${resumed}`);
      }
    }
    // F4
    for (const name of f.stamps?.keys() ?? []) {
      if (!f.files.has(name)) bad('F4', `"${f.rel}/${name}" has a stamp, not a known file`);
    }
    // F5
    if (f.stamps && liveHandle(f.watch) && !unconfirmed(f)) {
      bad('F5', `"${f.rel}" is stamped with a live watch and a confirmed listing`);
    }
    // F6
    const neverListed = f.listing === 'unlisted' || f.listing === 'unlistedFailed';
    if (f.rel !== '' && neverListed && (f.files.size > 0 || f.subs.size > 0)) {
      bad('F6', `"${f.rel}" knows entries without a confirmed listing`);
    }
  }
  return out;
}
