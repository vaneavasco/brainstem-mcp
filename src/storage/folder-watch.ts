import { promises as fs, watch as fsWatch } from 'node:fs';
import path from 'node:path';
import { isReservedName } from './path-policy.ts';
import type { ChangeEvent, WatchStats } from './types.ts';

export const WATCH_COALESCE_MS = 100;
export const POLL_STAT_CONCURRENCY = 32;

/** The part of fs.FSWatcher this module uses. */
export interface DirWatchHandle {
  on(event: 'error', listener: (error: unknown) => void): unknown;
  close(): void;
}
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
}

/** True for a vault-relative path (forward slashes) the watcher never reports or enters. */
export function isWatchIgnoredPath(rel: string): boolean {
  const segments = rel.split('/');
  if (segments.some((segment) => segment.startsWith('.'))) return true;
  return isReservedName(segments[0] as string);
}

const defaultWatchDir: WatchDir = (absDir, listener) =>
  fsWatch(absDir, { persistent: false, recursive: false }, (eventType, filename) =>
    listener(eventType, filename === null ? null : String(filename)),
  );

interface Folder {
  /** Vault-relative, forward slashes; '' for the root. */
  rel: string;
  abs: string;
  handle: DirWatchHandle | null;
  /** True when this folder has no live OS watch (events mode only). */
  failed: boolean;
  /** Regular files by name; the value is the `size:mtimeMs` stamp in polling mode, else ''. */
  files: Map<string, string>;
  subs: Set<string>;
}

type Kind = 'file' | 'dir';

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function isGone(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Watches a vault with one non-recursive OS watch per folder (or a timed scan in polling mode).
 * It only ever lists folders and `lstat`s entries: it never opens a file and never follows a link.
 * New names enter only from a folder listing, never from an event's file name.
 */
export class FolderWatcher {
  readonly ready: Promise<void>;

  private readonly root: string;
  private readonly pollMs: number | null;
  private readonly onChange: (event: ChangeEvent) => void;
  private readonly onError: ((error: unknown) => void) | undefined;
  private readonly watchDir: WatchDir;
  private readonly coalesceMs: number;
  private readonly folders = new Map<string, Folder>();
  private readonly queue = new Map<string, Set<string | null>>();
  private readonly idleWaiters: (() => void)[] = [];
  private tail: Promise<void> = Promise.resolve();
  private active = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** Paths (folders and files) whose last listing or lstat failed with a real error. */
  private readonly failing = new Set<string>();

  constructor(options: FolderWatcherOptions) {
    this.root = options.root;
    this.pollMs = options.pollMs ?? null;
    this.onChange = options.onChange;
    this.onError = options.onError;
    this.watchDir = options.watchDir ?? defaultWatchDir;
    this.coalesceMs = options.coalesceMs ?? WATCH_COALESCE_MS;
    this.active += 1;
    this.ready = this.initialScan().finally(() => {
      this.active -= 1;
      this.settle();
      if (this.pollMs !== null) this.schedulePoll();
      else if (this.queue.size > 0) this.armFlush();
    });
  }

  whenIdle(): Promise<void> {
    if (!this.busy()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  stats(): WatchStats {
    let failed = 0;
    for (const folder of this.folders.values()) if (folder.failed) failed += 1;
    return {
      mode: this.pollMs === null ? 'events' : 'polling',
      folders: this.folders.size,
      failed,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.flushTimer = null;
    this.pollTimer = null;
    for (const folder of this.folders.values()) this.closeHandle(folder);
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

  /** Runs `job` after every earlier job; a failing job goes to onError and never breaks the chain. */
  private run(job: () => Promise<void>): void {
    this.active += 1;
    this.tail = this.tail
      .then(async () => {
        await this.ready;
        if (!this.closed) await job();
      })
      .catch((error) => this.fail(error))
      .finally(() => {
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

  /** Report an error for a path only when it starts failing, not on every pass while it fails. */
  private failOnce(key: string, error: unknown): void {
    if (this.failing.has(key)) return;
    this.failing.add(key);
    this.fail(error);
  }

  /** Forget the failure state of a path (a file) or of a folder and everything below it. */
  private dropFailing(rel: string, tree: boolean): void {
    this.failing.delete(rel);
    if (!tree) return;
    this.failing.delete(`${rel}/`);
    const prefix = rel === '' ? '' : `${rel}/`;
    for (const key of [...this.failing]) if (key.startsWith(prefix)) this.failing.delete(key);
  }

  /** A listing of `folder` failed: a vanished folder is dropped, any other error is reported once. */
  private listFailed(folder: Folder, error: unknown): void {
    if (this.closed || this.folders.get(folder.rel) !== folder) return;
    if (isGone(error)) this.removeSubtree(folder.rel);
    else this.failOnce(folder.rel, error);
  }

  private childRel(parent: string, name: string): string {
    return parent === '' ? name : `${parent}/${name}`;
  }

  private ignoredName(parentRel: string, name: string): boolean {
    return isWatchIgnoredPath(this.childRel(parentRel, name));
  }

  private closeHandle(folder: Folder): void {
    const handle = folder.handle;
    folder.handle = null;
    if (!handle) return;
    try {
      handle.close();
    } catch {
      // already closed
    }
  }

  // ---- listing -------------------------------------------------------------

  /**
   * Names and kinds of the folder's regular files and subfolders; ignored names and links left
   * out. The name of a folder came from its parent's listing, and `readdir` follows a link, so
   * after EVERY listing the folder is `lstat`ed once more and the listing is used only when it is
   * still a real directory. Otherwise (a link, a file, gone) the listing is discarded and the
   * folder is dropped like any vanished folder (`delete` for what was known under it). When the
   * re-check itself fails the listing cannot be confirmed: it is discarded, the error is reported
   * once, and nothing is deleted (a new folder is forgotten so its parent's next listing tries
   * again; a known one counts as failed until a later listing is confirmed). Returns null when the
   * listing was discarded. What this cannot see is a swap after the re-check, and a swap of an
   * ANCESTOR: `lstat` follows links in the middle of a path, so a subfolder's own re-check never
   * catches that; the ancestor's next listing does.
   */
  private async list(folder: Folder, isNew = false): Promise<Map<string, Kind> | null> {
    const entries = await fs.readdir(folder.abs, { withFileTypes: true });
    const live = () => !this.closed && this.folders.get(folder.rel) === folder;
    if (!live()) return null;
    if (folder.rel !== '') {
      let real = false;
      try {
        real = (await fs.lstat(folder.abs)).isDirectory();
      } catch (error) {
        if (!live()) return null;
        if (!isGone(error)) {
          this.failOnce(folder.rel, error);
          if (isNew) {
            this.closeHandle(folder);
            this.folders.delete(folder.rel);
            this.detachFromParent(folder.rel);
          } else if (this.pollMs === null) {
            folder.failed = true;
          }
          return null;
        }
      }
      if (!live()) return null;
      if (!real) {
        this.removeSubtree(folder.rel);
        return null;
      }
    }
    this.failing.delete(folder.rel);
    this.failing.delete(`${folder.rel}/`);
    if (this.pollMs === null && folder.handle) folder.failed = false;
    const listing = new Map<string, Kind>();
    for (const entry of entries) {
      if (this.ignoredName(folder.rel, entry.name)) continue;
      if (entry.isFile()) listing.set(entry.name, 'file');
      else if (entry.isDirectory()) listing.set(entry.name, 'dir');
    }
    return listing;
  }

  private detachFromParent(rel: string): void {
    if (rel === '') return;
    const slash = rel.lastIndexOf('/');
    this.folders.get(slash < 0 ? '' : rel.slice(0, slash))?.subs.delete(rel.slice(slash + 1));
  }

  /** The `size:mtimeMs` stamp of a regular file; null when it is gone or not a regular file;
   *  `'unreadable'` when lstat failed for another reason (reported once, state left as it was). */
  private async stamp(rel: string, abs: string): Promise<string | null | 'unreadable'> {
    try {
      const st = await fs.lstat(abs);
      this.failing.delete(rel);
      return st.isFile() ? `${st.size}:${st.mtimeMs}` : null;
    } catch (error) {
      if (isGone(error)) return null;
      this.failOnce(rel, error);
      return 'unreadable';
    }
  }

  // ---- tree maintenance ----------------------------------------------------

  private attach(folder: Folder): void {
    if (this.pollMs !== null || this.closed) return;
    try {
      const handle = this.watchDir(folder.abs, (_eventType, filename) =>
        this.onWatchEvent(folder, filename),
      );
      handle.on('error', (error) => this.onHandleError(folder, handle, error));
      folder.handle = handle;
    } catch (error) {
      folder.failed = true;
      this.fail(error);
    }
  }

  /** Attach the watch, then list, record the files and recurse; `announce` emits `create`s. */
  private async addSubtree(rel: string, announce: boolean): Promise<void> {
    if (this.closed) return;
    const abs = rel === '' ? this.root : path.join(this.root, ...rel.split('/'));
    const folder: Folder = {
      rel,
      abs,
      handle: null,
      failed: false,
      files: new Map(),
      subs: new Set(),
    };
    this.folders.set(rel, folder);
    this.attach(folder);
    let listing: Map<string, Kind> | null;
    try {
      listing = await this.list(folder, true);
    } catch (error) {
      this.listFailed(folder, error);
      return;
    }
    if (!listing || this.closed || this.folders.get(rel) !== folder) return;
    const stamps = await this.stampAll(folder, listing);
    if (this.closed || this.folders.get(rel) !== folder) return;
    for (const [name, kind] of listing) {
      const childRel = this.childRel(rel, name);
      if (kind === 'file') {
        const stamp = stamps.get(name);
        if (stamp === undefined || stamp === null) continue;
        folder.files.set(name, stamp);
        if (announce) this.emit('create', childRel);
      } else {
        folder.subs.add(name);
        await this.addSubtree(childRel, announce);
        if (this.closed || this.folders.get(rel) !== folder) return;
      }
    }
  }

  /** Stamps of the listed files in polling mode (bounded concurrency); '' for all in events mode. */
  private async stampAll(
    folder: Folder,
    listing: Map<string, Kind>,
  ): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const names = [...listing].filter(([, kind]) => kind === 'file').map(([name]) => name);
    if (this.pollMs === null) {
      for (const name of names) out.set(name, '');
      return out;
    }
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < names.length && !this.closed) {
        const name = names[next++] as string;
        const stamp = await this.stamp(
          this.childRel(folder.rel, name),
          path.join(folder.abs, name),
        );
        if (stamp === 'unreadable') out.set(name, null);
        else if (stamp !== null) out.set(name, stamp);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(POLL_STAT_CONCURRENCY, names.length) }, worker),
    );
    return out;
  }

  /** Close the watches of `rel` and every tracked folder below it; emit `delete` for their files. */
  private removeSubtree(rel: string): void {
    const prefix = rel === '' ? '' : `${rel}/`;
    const doomed = [...this.folders.values()]
      .filter((f) => f.rel === rel || f.rel.startsWith(prefix))
      .sort((a, b) => (a.rel < b.rel ? -1 : 1));
    for (const folder of doomed) {
      this.closeHandle(folder);
      this.folders.delete(folder.rel);
      for (const name of folder.files.keys()) this.emit('delete', this.childRel(folder.rel, name));
    }
    this.dropFailing(rel, true);
    this.detachFromParent(rel);
  }

  /**
   * Bring `folder` in line with a fresh listing. `stamps` (polling) decides `update`s from stamp
   * changes; `queued` (events) names the known files an event mentioned.
   */
  private async reconcile(
    folder: Folder,
    listing: Map<string, Kind>,
    stamps: Map<string, string | null> | null,
    queued: Set<string | null>,
  ): Promise<void> {
    const live = () => !this.closed && this.folders.get(folder.rel) === folder;
    // A direct child that is no longer listed has no failure left to remember.
    const prefix = folder.rel === '' ? '' : `${folder.rel}/`;
    for (const key of [...this.failing]) {
      const child = key.slice(prefix.length);
      if (key.startsWith(prefix) && child !== '' && !child.includes('/') && !listing.has(child)) {
        this.failing.delete(key);
      }
    }
    for (const [name, kind] of listing) {
      if (!live()) return;
      const childRel = this.childRel(folder.rel, name);
      if (kind === 'file') {
        const stamp = stamps ? stamps.get(name) : '';
        if (stamp === undefined || stamp === null) continue;
        const known = folder.files.get(name);
        if (known === undefined) {
          folder.files.set(name, stamp);
          this.emit('create', childRel);
        } else if (stamps ? known !== stamp : queued.has(name)) {
          folder.files.set(name, stamp);
          this.emit('update', childRel);
        }
      } else if (!folder.subs.has(name)) {
        folder.subs.add(name);
        await this.addSubtree(childRel, true);
      }
    }
    if (!live()) return;
    for (const name of [...folder.files.keys()]) {
      if (stamps?.get(name) === null) continue;
      if (listing.get(name) !== 'file' || (stamps && !stamps.has(name))) {
        folder.files.delete(name);
        this.dropFailing(this.childRel(folder.rel, name), false);
        this.emit('delete', this.childRel(folder.rel, name));
      }
    }
    for (const name of [...folder.subs]) {
      if (listing.get(name) !== 'dir') this.removeSubtree(this.childRel(folder.rel, name));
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

  private onWatchEvent(folder: Folder, filename: string | null): void {
    if (this.closed) return;
    if (filename !== null && this.ignoredName(folder.rel, filename)) return;
    let names = this.queue.get(folder.rel);
    if (!names) {
      names = new Set();
      this.queue.set(folder.rel, names);
    }
    names.add(filename);
    this.armFlush();
  }

  private armFlush(): void {
    if (this.closed || this.flushTimer || this.queue.size === 0) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const batch = [...this.queue].sort(([a], [b]) => (a < b ? -1 : 1));
      this.queue.clear();
      this.run(() => this.flush(batch));
    }, this.coalesceMs);
    this.flushTimer.unref();
  }

  private async flush(batch: [string, Set<string | null>][]): Promise<void> {
    for (const [rel, names] of batch) {
      if (this.closed) return;
      const folder = this.folders.get(rel);
      if (!folder) continue;
      try {
        await this.flushFolder(folder, names);
      } catch (error) {
        this.fail(error);
      }
    }
  }

  private async flushFolder(folder: Folder, names: Set<string | null>): Promise<void> {
    const allKnown = [...names].every(
      (n) => n !== null && (folder.files.has(n) || folder.subs.has(n)),
    );
    if (allKnown) {
      const kinds = new Map<string, Kind | null>();
      for (const name of names as Set<string>) {
        const childRel = this.childRel(folder.rel, name);
        try {
          const st = await fs.lstat(path.join(folder.abs, name));
          this.failing.delete(childRel);
          kinds.set(name, st.isFile() ? 'file' : st.isDirectory() ? 'dir' : null);
        } catch (error) {
          // Any other error concerns this name only: report it once, leave its state, go on.
          if (!isGone(error)) this.failOnce(childRel, error);
          else kinds.set(name, null);
        }
        if (this.closed || this.folders.get(folder.rel) !== folder) return;
      }
      // The other kind under a known name decides nothing here: the listing path picks it up.
      const swapped = [...kinds].some(([name, kind]) =>
        folder.files.has(name) ? kind === 'dir' : kind === 'file',
      );
      if (!swapped) {
        for (const [name, kind] of kinds) {
          const childRel = this.childRel(folder.rel, name);
          if (folder.files.has(name)) {
            if (kind === 'file') this.emit('update', childRel);
            else {
              folder.files.delete(name);
              this.dropFailing(childRel, false);
              this.emit('delete', childRel);
            }
          } else if (kind !== 'dir') {
            this.removeSubtree(childRel);
          }
        }
        return;
      }
    }
    const noticeIfNull = () => {
      if (!names.has(null)) return;
      this.fail(
        new Error(
          'A change arrived without a file name; events mode cannot compare sizes and dates, so the caller should reconcile.',
        ),
      );
    };
    let listing: Map<string, Kind> | null;
    try {
      listing = await this.list(folder);
    } catch (error) {
      this.listFailed(folder, error);
      noticeIfNull();
      return;
    }
    if (!listing) {
      noticeIfNull();
      return;
    }
    await this.reconcile(folder, listing, null, names);
    noticeIfNull();
  }

  private onHandleError(folder: Folder, handle: DirWatchHandle, error: unknown): void {
    if (this.closed || folder.handle !== handle) return;
    this.closeHandle(folder);
    this.run(async () => {
      if (this.folders.get(folder.rel) !== folder) return;
      try {
        await fs.lstat(folder.abs);
      } catch (statError) {
        if (isGone(statError)) {
          this.removeSubtree(folder.rel);
          return;
        }
      }
      folder.failed = true;
      this.fail(error);
    });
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

  private async pass(): Promise<void> {
    const rels = [...this.folders.keys()].sort();
    for (const rel of rels) {
      if (this.closed) return;
      const folder = this.folders.get(rel);
      if (!folder) continue;
      let listing: Map<string, Kind> | null;
      try {
        listing = await this.list(folder);
      } catch (error) {
        this.listFailed(folder, error);
        continue;
      }
      if (!listing) continue;
      try {
        const stamps = await this.stampAll(folder, listing);
        await this.reconcile(folder, listing, stamps, new Set());
      } catch (error) {
        this.failOnce(`${rel}/`, error);
      }
    }
  }
}
