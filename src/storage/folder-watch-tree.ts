/**
 * The folders the watcher tracks, by vault-relative path.
 *
 * Owns: the map of tracked folders. A folder enters it only through `add` (its name came from its
 * parent's listing, or it is the vault folder) and leaves it only through `drop` (with a `delete`
 * for every file known below it) or `clear` (on `close()`). Also the stamp helpers, which write a
 * folder's `stamps`.
 * May ask: to emit the `delete`s of a dropped subtree.
 * Never: reads the disk; drops the vault folder (a vault folder that is gone is lost, not dropped).
 */
import path from 'node:path';
import type { Outlet } from './folder-watch-core.ts';
import { byRel, childRel, splitRel } from './folder-watch-helpers.ts';
import type { Probe } from './folder-watch-look.ts';
import {
  allClosed,
  type DirWatchHandle,
  due,
  type Folder,
  handleOf,
  newFolder,
  watchMissing,
} from './folder-watch-state.ts';

export class Tree {
  readonly #folders = new Map<string, Folder>();
  readonly #vaultPath: string;
  readonly #events: boolean;
  readonly #outlet: Pick<Outlet, 'emit'>;

  constructor(vaultPath: string, events: boolean, outlet: Pick<Outlet, 'emit'>) {
    this.#vaultPath = vaultPath;
    this.#events = events;
    this.#outlet = outlet;
  }

  /** The map itself, read-only, for `stats()` and the test view. */
  get folders(): ReadonlyMap<string, Folder> {
    return this.#folders;
  }

  get(rel: string): Folder | undefined {
    return this.#folders.get(rel);
  }

  /** `folder` is the one tracked under its path. */
  holds(folder: Folder): boolean {
    return this.#folders.get(folder.rel) === folder;
  }

  /** The folder that holds `rel` (undefined for the vault folder), and `rel`'s own name. */
  parentOf(rel: string): [Folder | undefined, string] {
    if (rel === '') return [undefined, ''];
    const [parentRel, name] = splitRel(rel);
    return [this.#folders.get(parentRel), name];
  }

  /** Tracks a new record for the folder at `rel`. A name its parent remembers as one to try again
   *  (`subsToRetry`) starts inside the episode that name's report opened. */
  add(rel: string): Folder {
    const abs = rel === '' ? this.#vaultPath : path.join(this.#vaultPath, ...rel.split('/'));
    const [parent, name] = this.parentOf(rel);
    const remembered = parent?.subsToRetry.has(name) === true;
    const folder = newFolder(rel, abs, { eventsMode: this.#events, remembered });
    this.#folders.set(rel, folder);
    return folder;
  }

  /** Closes the watches of `rel` and of every tracked folder below it, forgets them, and emits
   *  `delete` for their files. Never the vault folder. */
  drop(rel: string): void {
    if (rel === '') return;
    const prefix = `${rel}/`;
    const doomed = [...this.#folders.values()]
      .filter((f) => f.rel === rel || f.rel.startsWith(prefix))
      .sort(byRel);
    for (const folder of doomed) {
      closeQuietly(handleOf(folder.watch));
      this.#folders.delete(folder.rel);
      for (const name of folder.files) this.#outlet.emit('delete', childRel(folder.rel, name));
    }
    const [parent, name] = this.parentOf(rel);
    parent?.subs.delete(name);
  }

  /** Closes every watch; in events mode every folder then counts as `failed`. Like a break of
   *  each (`allClosed`): an open episode stays open and what it counted starts again. */
  closeEveryWatch(): void {
    for (const folder of this.#folders.values()) {
      const handle = handleOf(folder.watch);
      folder.watch = allClosed(folder.watch);
      closeQuietly(handle);
    }
  }

  /** `close()`: every watch closed, every folder forgotten, nothing emitted. */
  clear(): void {
    for (const folder of this.#folders.values()) closeQuietly(handleOf(folder.watch));
    this.#folders.clear();
  }

  /** Every tracked path, sorted: parents first. */
  rels(): string[] {
    return [...this.#folders.keys()].sort();
  }

  /** The folders a retry tick looks at (`due`), parents first. */
  dueSorted(): Folder[] {
    return [...this.#folders.values()].filter(due).sort(byRel);
  }

  anyDue(): boolean {
    return [...this.#folders.values()].some(due);
  }

  /** Whether a listing of `folder` compares its files by stamps: always in polling mode; in events
   *  mode while it has no watch (`watchMissing`), so that an edit, which a listing alone cannot
   *  show, is found by the retry tick and not only by the timed reconcile; and until stamps kept
   *  from then have been compared (`dropStamps`). */
  stamping(folder: Folder): boolean {
    return !this.#events || watchMissing(folder.watch) || folder.stamps !== null;
  }
}

/** Closes an OS watch, if there is one; a handle that is already closed is no error. */
export function closeQuietly(handle: DirWatchHandle | null): void {
  if (!handle) return;
  try {
    handle.close();
  } catch {
    // already closed
  }
}

/** Records the stamp of the known file `name` of a stamped folder. */
export function setStamp(folder: Folder, name: string, stamp: string): void {
  folder.stamps ??= new Map();
  folder.stamps.set(name, stamp);
}

/** Records what `probes` (one `stampAll`, confirmed) found for the files `folder` knows. */
export function recordStamps(folder: Folder, probes: ReadonlyMap<string, Probe>): void {
  for (const [name, probe] of probes) {
    if (probe.state === 'found' && probe.kind === 'file' && folder.files.has(name)) {
      setStamp(folder, name, probe.stamp);
    }
  }
  folder.stamps ??= new Map();
}

/** Its watch is back and a listing has compared the stamps: its events say what changes from now
 *  on, and stamps would go stale. */
export function dropStamps(folder: Folder): void {
  folder.stamps = null;
}
