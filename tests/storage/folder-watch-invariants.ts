import { type FolderWatcher, isWatchIgnoredPath } from '../../src/storage/folder-watch.ts';

/** `NO_STAMP` in folder-watch.ts: a known file's value while no stamp is kept for it. */
const NO_STAMP = '';

/** The private state the invariants are about, read the way the watcher tests read it. */
interface FolderState {
  rel: string;
  handle: unknown;
  identity: string | null;
  failed: boolean;
  held: number;
  unconfirmed: boolean;
  listed: boolean;
  stamped: boolean;
  files: Map<string, string>;
  subs: Set<string>;
  reported: { pass: boolean; watch: boolean; resumed: boolean; entries: Set<string> };
}

interface WatcherState {
  closed: boolean;
  pollMs: number | null;
  settleTicks: number;
  folders: Map<string, FolderState>;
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

/** What a fake `watchDir` counted, per vault-relative folder path: watches opened and closed. */
export interface WatchCounts {
  opens: Map<string, number>;
  closes: Map<string, number>;
}

/**
 * The invariants listed at `Folder` in `src/storage/folder-watch.ts` that `watcher` breaks
 * right now, one line each (empty: none), and three more checked here only:
 * - P1. No tracked folder and no known file has a path the watcher ignores (`isWatchIgnoredPath`:
 *   a dot name at any depth, the reserved name at the root).
 * - P2. With the fake watch's `counts`: for every path, the watches opened minus those closed is
 *   1 exactly when that folder is tracked with a handle, else 0 (no watch handle leaks).
 * - P3. `stats().failed` is what the flags say: every folder while `rootLost`, else the folders
 *   that are `failed` or `unconfirmed`.
 * Call it only while the watcher is open and idle.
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
      if (f.handle !== null || f.failed || f.stamped || f.held > 0) {
        bad('W2', `"${f.rel}" has watch state in polling mode`);
      }
      if (f.reported.watch || f.reported.resumed) bad('W2', `"${f.rel}" has an episode`);
      for (const [name, stamp] of f.files) {
        if (stamp === NO_STAMP) bad('W2', `"${f.rel}/${name}" has no stamp in polling mode`);
      }
    }
  }
  // W3
  if (events) {
    const due = folders.filter((f) => f.failed || f.unconfirmed || f.reported.watch);
    if ((w.rootLost || due.length > 0) && w.retryTimer === null) {
      bad('W3', `no retry timer, with ${w.rootLost ? 'the root lost' : `"${due[0]?.rel}" due`}`);
    }
  }
  // W4
  if (events && w.rootLost) {
    for (const f of folders) if (!f.failed) bad('W4', `"${f.rel}" is not failed, root lost`);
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
    for (const name of f.files.keys()) {
      const rel = f.rel === '' ? name : `${f.rel}/${name}`;
      if (isWatchIgnoredPath(rel)) bad('P1', `"${rel}" is known, ignored`);
    }
  }
  // P2
  if (counts) {
    const paths = new Set([...counts.opens.keys(), ...counts.closes.keys()]);
    for (const rel of paths) {
      const live = (counts.opens.get(rel) ?? 0) - (counts.closes.get(rel) ?? 0);
      const want = w.folders.get(rel)?.handle ? 1 : 0;
      if (live !== want) bad('P2', `"${rel}": ${live} watch(es) open, ${want} expected`);
    }
  }
  // P3
  const failed = w.rootLost
    ? folders.length
    : folders.filter((f) => f.failed || f.unconfirmed).length;
  if (watcher.stats().failed !== failed) {
    bad('P3', `stats().failed is ${watcher.stats().failed}, the flags say ${failed}`);
  }
  if (!events) return out;
  for (const f of folders) {
    // F1
    if (f.failed !== (f.handle === null)) {
      bad('F1', `"${f.rel}": failed ${f.failed}, handle ${f.handle === null ? 'none' : 'open'}`);
    }
    // F2
    if (f.held > 0 && !(f.reported.watch && !f.failed && f.held < w.settleTicks)) {
      bad('F2', `"${f.rel}": held ${f.held}, episode ${f.reported.watch}, failed ${f.failed}`);
    }
    // F3
    if (f.reported.resumed && !f.reported.watch) bad('F3', `"${f.rel}": resumed, no episode`);
    // F4
    if (!f.stamped) {
      for (const [name, stamp] of f.files) {
        if (stamp !== NO_STAMP) bad('F4', `"${f.rel}/${name}" has a stamp, folder not stamped`);
      }
    }
    // F5
    if (f.stamped && !f.failed && !f.unconfirmed) {
      bad('F5', `"${f.rel}" is stamped with a live watch and a confirmed listing`);
    }
    // F6
    if (f.rel !== '' && !f.listed && (f.files.size > 0 || f.subs.size > 0)) {
      bad('F6', `"${f.rel}" knows entries without a confirmed listing`);
    }
  }
  return out;
}
