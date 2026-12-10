import { type Dirent, promises as fs, watch as fsWatch } from 'node:fs';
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
  /** True while this folder's last listing failed or could not be confirmed: what is recorded
   *  for it may be out of date (for a new folder: nothing is recorded yet). Both modes. */
  unconfirmed: boolean;
  /** Regular files by name; the value is the `size:mtimeMs` stamp in polling mode, else ''. */
  files: Map<string, string>;
  subs: Set<string>;
}

type Kind = 'file' | 'dir';

/** What one `lstat` of a name found. */
type Probe =
  | { state: 'found'; kind: Kind | null; stamp: string }
  | { state: 'gone' }
  | { state: 'error'; error: unknown };

/** A folder's listing and, in polling mode, its files' stamps, used only once confirmed. */
interface Survey {
  listing: Map<string, Kind>;
  /** null in events mode; in polling mode a stamp per readable file, null for an unreadable one,
   *  no entry for a file that is gone or no longer a regular file. */
  stamps: Map<string, string | null> | null;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function isGone(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Watches a vault with one non-recursive OS watch per folder (or a timed scan in polling mode).
 * It only ever lists folders and `lstat`s entries and never opens a file. It never walks into an
 * entry that is a link, and it confirms a folder with `lstat` after reading it and before using
 * what it read there (`confirm`, which also says what that does not cover). New names enter only
 * from a folder listing, never from an event's file name.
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
    for (const folder of this.folders.values()) {
      if (folder.failed || folder.unconfirmed) failed += 1;
    }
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

  /** True while `folder` is the one tracked under its path and the watcher is open. */
  private live(folder: Folder): boolean {
    return !this.closed && this.folders.get(folder.rel) === folder;
  }

  /** A listing of `folder` failed: a vanished folder is dropped; any other error leaves what is
   *  known and marks the folder unconfirmed, like a confirmation that fails. */
  private listFailed(folder: Folder, error: unknown): void {
    if (!this.live(folder)) return;
    if (isGone(error)) this.removeSubtree(folder.rel);
    else this.markUnconfirmed(folder, error);
  }

  /** What was read in `folder` is not used: it keeps its watch and what is known, counts in
   *  `failed`, the error is reported once, and the next listing of it tries again. */
  private markUnconfirmed(folder: Folder, error: unknown): void {
    folder.unconfirmed = true;
    this.failOnce(folder.rel, error);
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
   * Confirms that `folder` is still a real directory, AFTER its contents were read and BEFORE
   * anything read there is recorded, emitted or reported. Every route that reads a folder's
   * contents comes through here: each listing (`survey`: the scan, a flush, a polling pass), the
   * per-name `lstat`s of a flush for known names, and a watch's `error`. A folder's name came from
   * its parent's listing, and both `readdir(folder)` and `lstat(folder/name)` go through the
   * folder if it was swapped for a link; an `lstat` of the folder itself does not.
   * - `'real'`: what was read may be used.
   * - `'dropped'`: the folder is a link, a file or gone, so it is removed like any vanished folder
   *   (`delete` for what was known under it, watches closed, failure keys dropped) and what was
   *   read is thrown away; also returned when the folder is no longer tracked at all.
   * - `'unconfirmed'`: the `lstat` failed with another error. What was read is thrown away and
   *   nothing is deleted; the folder keeps its watch and what was known (a new folder: nothing),
   *   counts in `failed`, the error is reported once, and its next event, the next polling pass or
   *   its parent's next listing tries again.
   * Not covered: a swap after this check, and a swap of an ANCESTOR (`lstat` follows links in the
   * middle of a path). Until that ancestor is next listed, and then dropped, what is read below it
   * is used, so paths below it can be reported. The vault root is checked for being gone only, not
   * for its kind: it is the real path the caller gave, not a name taken from a listing.
   */
  private async confirm(folder: Folder): Promise<'real' | 'dropped' | 'unconfirmed'> {
    let real: boolean;
    try {
      const st = await fs.lstat(folder.abs);
      real = folder.rel === '' || st.isDirectory();
    } catch (error) {
      if (!this.live(folder)) return 'dropped';
      if (isGone(error)) {
        this.removeSubtree(folder.rel);
        return 'dropped';
      }
      this.markUnconfirmed(folder, error);
      return 'unconfirmed';
    }
    if (!this.live(folder)) return 'dropped';
    if (!real) {
      this.removeSubtree(folder.rel);
      return 'dropped';
    }
    return 'real';
  }

  /**
   * Lists `folder` (ignored names and links left out), `lstat`s its files in polling mode, then
   * confirms the folder. Returns null when nothing read may be used; the failure, or what the
   * confirmation found, has been dealt with then. Errors of single files are reported only once
   * the folder is confirmed, so nothing read through a link is reported either.
   */
  private async survey(folder: Folder): Promise<Survey | null> {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(folder.abs, { withFileTypes: true });
    } catch (error) {
      this.listFailed(folder, error);
      return null;
    }
    if (!this.live(folder)) return null;
    const listing = new Map<string, Kind>();
    for (const entry of entries) {
      if (this.ignoredName(folder.rel, entry.name)) continue;
      if (entry.isFile()) listing.set(entry.name, 'file');
      else if (entry.isDirectory()) listing.set(entry.name, 'dir');
    }
    const probes = await this.stampAll(folder, listing);
    if (!this.live(folder) || (await this.confirm(folder)) !== 'real') return null;
    this.failing.delete(folder.rel);
    folder.unconfirmed = false;
    if (!probes) return { listing, stamps: null };
    const stamps = new Map<string, string | null>();
    for (const [name, probe] of probes) {
      const childRel = this.childRel(folder.rel, name);
      if (probe.state === 'error') {
        // This file only: reported once, its state left as it was.
        this.failOnce(childRel, probe.error);
        stamps.set(name, null);
      } else if (probe.state === 'found') {
        this.failing.delete(childRel);
        if (probe.kind === 'file') stamps.set(name, probe.stamp);
      }
    }
    return { listing, stamps };
  }

  private detachFromParent(rel: string): void {
    if (rel === '') return;
    const slash = rel.lastIndexOf('/');
    this.folders.get(slash < 0 ? '' : rel.slice(0, slash))?.subs.delete(rel.slice(slash + 1));
  }

  /** One `lstat` of an entry; nothing is recorded or reported here. */
  private async probe(abs: string): Promise<Probe> {
    try {
      const st = await fs.lstat(abs);
      const kind = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : null;
      return { state: 'found', kind, stamp: `${st.size}:${st.mtimeMs}` };
    } catch (error) {
      return isGone(error) ? { state: 'gone' } : { state: 'error', error };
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

  /** Attach the watch, then list, record the files and recurse; `announce` emits `create`s. A
   *  folder whose listing cannot be confirmed stays recorded, empty and watched (`survey`). */
  private async addSubtree(rel: string, announce: boolean): Promise<void> {
    if (this.closed) return;
    const abs = rel === '' ? this.root : path.join(this.root, ...rel.split('/'));
    const folder: Folder = {
      rel,
      abs,
      handle: null,
      failed: false,
      unconfirmed: false,
      files: new Map(),
      subs: new Set(),
    };
    this.folders.set(rel, folder);
    this.attach(folder);
    const survey = await this.survey(folder);
    if (!survey || !this.live(folder)) return;
    for (const [name, kind] of survey.listing) {
      const childRel = this.childRel(rel, name);
      if (kind === 'file') {
        const stamp = survey.stamps ? survey.stamps.get(name) : '';
        if (stamp === undefined || stamp === null) continue;
        folder.files.set(name, stamp);
        if (announce) this.emit('create', childRel);
      } else {
        folder.subs.add(name);
        await this.addSubtree(childRel, announce);
        if (!this.live(folder)) return;
      }
    }
  }

  /** One `lstat` per listed file in polling mode (bounded concurrency); null in events mode. */
  private async stampAll(
    folder: Folder,
    listing: Map<string, Kind>,
  ): Promise<Map<string, Probe> | null> {
    if (this.pollMs === null) return null;
    const out = new Map<string, Probe>();
    const names = [...listing].filter(([, kind]) => kind === 'file').map(([name]) => name);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < names.length && !this.closed) {
        const name = names[next++] as string;
        out.set(name, await this.probe(path.join(folder.abs, name)));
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

  /** List `folder` and, once that listing is confirmed, bring it in line. False when the listing
   *  was not used. A throwing `reconcile` propagates. */
  private async refresh(folder: Folder, queued: Set<string | null>): Promise<boolean> {
    const survey = await this.survey(folder);
    if (!survey) return false;
    await this.reconcile(folder, survey.listing, survey.stamps, queued);
    return true;
  }

  /**
   * Bring `folder` in line with a fresh, confirmed listing. `stamps` (polling) decides `update`s
   * from stamp changes; `queued` (events) names the known files an event mentioned.
   */
  private async reconcile(
    folder: Folder,
    listing: Map<string, Kind>,
    stamps: Map<string, string | null> | null,
    queued: Set<string | null>,
  ): Promise<void> {
    // A direct child that is no longer listed has no failure left to remember. Nothing to do in
    // the normal case (no failures); otherwise one walk of the failure set per reconciled folder,
    // so a polling pass costs folders x remembered failures.
    if (this.failing.size > 0) {
      const prefix = folder.rel === '' ? '' : `${folder.rel}/`;
      for (const key of [...this.failing]) {
        const child = key.slice(prefix.length);
        if (key.startsWith(prefix) && child !== '' && !child.includes('/') && !listing.has(child)) {
          this.failing.delete(key);
        }
      }
    }
    for (const [name, kind] of listing) {
      if (!this.live(folder)) return;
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
      } else if (stamps === null) {
        // A known subfolder whose last listing was not used is tried again by its parent's
        // listing. (In polling mode the same pass lists it right after its parent anyway.) When
        // the batch also holds the child's own event, that event is handled after this retry and
        // can add an `update` right after the `create` for the same file: redundant, not wrong.
        const child = this.folders.get(childRel);
        if (child?.unconfirmed) await this.refresh(child, new Set());
      }
    }
    if (!this.live(folder)) return;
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
    // A folder whose last listing was not used goes through a listing: what is known may be stale.
    const allKnown =
      !folder.unconfirmed &&
      [...names].every((n) => n !== null && (folder.files.has(n) || folder.subs.has(n)));
    if (allKnown) {
      const probes = new Map<string, Probe>();
      for (const name of names as Set<string>) {
        probes.set(name, await this.probe(path.join(folder.abs, name)));
        if (!this.live(folder)) return;
      }
      // Every `lstat` above went through the folder: confirm it before anything found is used.
      if ((await this.confirm(folder)) !== 'real') return;
      const kinds = new Map<string, Kind | null>();
      for (const [name, probe] of probes) {
        const childRel = this.childRel(folder.rel, name);
        if (probe.state === 'error') {
          // Any other error concerns this name only: report it once, leave its state, go on.
          this.failOnce(childRel, probe.error);
          continue;
        }
        if (probe.state === 'found') this.failing.delete(childRel);
        kinds.set(name, probe.state === 'found' ? probe.kind : null);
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
    try {
      await this.refresh(folder, names);
    } finally {
      if (names.has(null)) {
        this.fail(
          new Error(
            'A change arrived without a file name; events mode cannot compare sizes and dates, so the caller should reconcile.',
          ),
        );
      }
    }
  }

  private onHandleError(folder: Folder, handle: DirWatchHandle, error: unknown): void {
    if (this.closed || folder.handle !== handle) return;
    this.closeHandle(folder);
    this.run(async () => {
      if (!this.live(folder)) return;
      // No longer a real directory (a link, a file, gone): removed, nothing to report.
      if ((await this.confirm(folder)) === 'dropped') return;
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
      // `${rel}/` stands for a pass that threw for this folder (the listing has its own key,
      // `rel`). Only a pass that got through its listing, stamps and reconcile clears it.
      try {
        if (await this.refresh(folder, new Set())) this.failing.delete(`${rel}/`);
      } catch (error) {
        this.failOnce(`${rel}/`, error);
      }
    }
  }
}
