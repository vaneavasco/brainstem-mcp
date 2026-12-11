/**
 * On Windows, one recursive OS watch on the vault folder, shared by every folder.
 *
 * Why: Windows refuses to rename a folder while a handle is open on a folder below it, and one OS
 * watch per folder holds a handle on every folder (ADR 0009). With one watch on the vault folder
 * the only handle the watcher holds is on the vault folder itself, so nothing below it is blocked.
 *
 * Owns: the one OS watch (`watchTree`, by default `fs.watch` with `recursive: true`, the one disk
 * call this module makes) and the registry of the folders that share it: each `watchDir` call is a
 * registration, keyed by its folder's path, whose handle is the `DirWatchHandle` the watcher holds
 * for that folder. An event is routed by the folder part of its file name (relative to the vault
 * folder) to the registrations of that folder, under the bare name; an event without a name goes
 * to every registration; an error of the OS watch ends it and goes to every registration's error
 * listeners.
 * May ask: nothing of the watcher; it is reached only through the `WatchDir` seam.
 * Never: lists a folder, `lstat`s or opens an entry; delivers an event to a folder other than the
 * one its file name names (not to an ancestor: a folder without a registration gets nothing, as a
 * folder without a watch does); delivers anything to a registration after its `close()`.
 */

import { watch as fsWatch } from 'node:fs';
import nodePath, { type PlatformPath } from 'node:path';
import type { DirWatchHandle } from './folder-watch-state.ts';
import { defaultWatchDir, type WatchDir } from './folder-watch-watches.ts';

/** Opens the one OS watch: by default fs.watch(absRoot, { persistent: false, recursive: true }). */
export type WatchTree = (
  absRoot: string,
  listener: (eventType: string, filename: string | null) => void,
) => DirWatchHandle;

export const defaultWatchTree: WatchTree = (absRoot, listener) =>
  fsWatch(absRoot, { persistent: false, recursive: true }, (eventType, filename) =>
    listener(eventType, filename === null ? null : String(filename)),
  );

export interface SharedWatchOptions {
  /** The vault folder, as the watcher holds it. */
  root: string;
  /** Default: defaultWatchTree. */
  watchTree?: WatchTree;
  /** Default: node:path of the machine. Tests pass node:path/win32. */
  path?: PlatformPath;
  /** Folder paths are compared without regard to letter case. Default: true. */
  foldCase?: boolean;
}

/** One `watchDir` call: its folder's key, its listener, its error listeners. `closed` once its
 *  `close()` ran: nothing is delivered to it from then on. */
interface Registration {
  readonly key: string;
  readonly listener: (eventType: string, filename: string | null) => void;
  readonly onError: ((error: unknown) => void)[];
  closed: boolean;
}

/** A WatchDir whose handles all share one recursive OS watch on `root`. */
export function sharedWatchDir(options: SharedWatchOptions): WatchDir {
  const { root } = options;
  const watchTree = options.watchTree ?? defaultWatchTree;
  const p = options.path ?? nodePath;
  const foldCase = options.foldCase ?? true;
  const keyOf = (abs: string): string => {
    const normal = p.normalize(abs);
    return foldCase ? normal.toLowerCase() : normal;
  };
  /** The OS watch while one is open; null before the first registration, after the last one is
   *  closed, and after an error. */
  let os: DirWatchHandle | null = null;
  /** The registrations served by `os`, by folder key. */
  const registry = new Map<string, Set<Registration>>();

  const deliver = (eventType: string, filename: string | null): void => {
    let targets: Registration[];
    let name: string | null = null;
    if (filename === null) {
      // Changes were lost somewhere below the vault folder: every folder lists itself again.
      targets = [...registry.values()].flatMap((set) => [...set]);
    } else {
      const set = registry.get(keyOf(p.join(root, p.dirname(filename))));
      if (!set) return; // a folder nobody registered: as a folder without a watch, nothing
      targets = [...set];
      name = p.basename(filename);
    }
    eachOf(targets, (reg) => {
      if (!reg.closed) reg.listener(eventType, name);
    });
  };

  const closeOs = (): void => {
    const handle = os;
    os = null;
    try {
      handle?.close();
    } catch {
      // already closed
    }
  };

  const fail = (error: unknown): void => {
    const all = [...registry.values()].flatMap((set) => [...set]);
    // Closed and forgotten first, the registry emptied: a `watchDir` call made from an error
    // listener opens a new OS watch, which serves none of the registrations made before.
    closeOs();
    registry.clear();
    const calls = all.flatMap((reg) => [...reg.onError].map((cb) => ({ reg, cb })));
    eachOf(calls, ({ reg, cb }) => {
      if (!reg.closed) cb(error);
    });
  };

  const open = (): DirWatchHandle => {
    let handle: DirWatchHandle | null = null;
    handle = watchTree(root, (eventType, filename) => {
      if (handle !== null && os === handle) deliver(eventType, filename);
    });
    const opened = handle;
    opened.on('error', (error) => {
      if (os === opened) fail(error);
    });
    return opened;
  };

  return (absDir, listener) => {
    if (os === null) os = open(); // throws when it cannot be opened: nothing is registered
    const reg: Registration = { key: keyOf(absDir), listener, onError: [], closed: false };
    let set = registry.get(reg.key);
    if (!set) {
      set = new Set();
      registry.set(reg.key, set);
    }
    set.add(reg);
    return {
      on: (_event, cb) => {
        reg.onError.push(cb);
      },
      close: () => {
        if (reg.closed) return;
        reg.closed = true;
        const own = registry.get(reg.key);
        // Not there: an error emptied the registry since; the OS watch it shared is gone already.
        if (!own?.delete(reg)) return;
        if (own.size === 0) registry.delete(reg.key);
        if (registry.size === 0) closeOs();
      },
    };
  };
}

/** Calls `call` on every item, even when one throws; then throws the first error, if any. One
 *  listener that throws must not keep an event, or an error, from the folders after it: after an
 *  error of the OS watch the registry is empty, so a folder that missed it would keep a handle
 *  that looks live and never hears of anything again. */
function eachOf<T>(items: readonly T[], call: (item: T) => void): void {
  let first: { error: unknown } | null = null;
  for (const item of items) {
    try {
      call(item);
    } catch (error) {
      first ??= { error };
    }
  }
  if (first) throw first.error;
}

/** The WatchDir a FolderWatcher uses when it is given none: shared on Windows, one per folder
 *  elsewhere. `watchTree` only matters on Windows (tests). */
export function osWatchDir(
  root: string,
  platform: NodeJS.Platform = process.platform,
  watchTree?: WatchTree,
): WatchDir {
  if (platform !== 'win32') return defaultWatchDir;
  return sharedWatchDir(watchTree ? { root, watchTree } : { root });
}
