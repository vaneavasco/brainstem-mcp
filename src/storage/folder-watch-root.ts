/**
 * The vault folder's rule: the first look that shows the vault path is no real directory (gone,
 * a link or a file) marks the vault folder lost, and nothing below it is read, emitted or
 * forgotten until a look shows a directory there again. Another error (EACCES, EIO) never loses
 * it.
 *
 * Owns: `lost`, set by `lose` and cleared by `listingConfirmed` (a confirmed listing of the vault
 * folder), nowhere else. Here too: how long a lost vault path waits for its first retry
 * (`WATCH_FIRST_RETRY_MS`, in `lose`; the ones after it come at the retry period), and the vault
 * path check once per retry period (`checkPath`; its timer is `Retry`'s). It writes the vault
 * folder record's `identity` (`noFolderAt`), `watch` (`afterRetryListing`) and `listing`
 * (replaced). The found-again resume has two halves: events mode's here (`afterRetryListing`),
 * polling mode's in `Poll.pass`. The other modules ask `lost` and `blocks`, or hand a
 * vault-folder case to one of the methods below, which do nothing for a sub-folder.
 * May ask: whether the watcher is closed, to report an error, the tracked vault folder record, to
 * close every watch, to compare an identity, to arm the retry timer or run a tick now.
 * Never: reads below the vault path, drops a folder, emits an event.
 */
import { type BigIntStats, promises as fs, type Stats } from 'node:fs';
import type { Chain, Outlet } from './folder-watch-core.ts';
import { identityOf, isGone, notAFolder } from './folder-watch-helpers.ts';
import { type Gate, type Identity, type Sealed, sealed } from './folder-watch-look.ts';
import {
  type Folder,
  listedOnce,
  resumeReported,
  vaultFolderReplaced,
} from './folder-watch-state.ts';
import type { Tree } from './folder-watch-tree.ts';

/** What a folder that answered gone turned out to be: dealt with here (the vault folder lost or
 *  replaced, or the watcher closed), to be dropped (the vault folder is there and the same), or
 *  undecided (the vault path could not be examined: the folder stays, unconfirmed). */
export type GoneVerdict = 'handled' | 'drop' | { readonly unconfirmed: unknown };

/** How a retry tick began: the vault folder was not lost, or it was and a look found a directory
 *  at its path again. */
export type TickStart = 'notLost' | 'foundAgain';

/** Events mode: how long after the vault folder is found lost the retry timer first looks for it
 *  again (a vault path that answered gone for an instant is back within this); the looks after
 *  that one come at the retry period. */
export const WATCH_FIRST_RETRY_MS = 1_000;

/** The retry timer, as the modules that only arm it see it. */
export interface RetryArm {
  /** Arms the retry timer (events mode), unless it is armed already. */
  arm(): void;
  /** Arms the retry timer to fire within `ms` (no later than the retry period); one armed to fire
   *  later is set again. */
  soon(ms: number): void;
  /** Queues a retry tick on the job chain now. */
  tickNow(): void;
}

export interface VaultRootDeps {
  path: string;
  events: boolean;
  firstRetryMs: number;
  chain: Pick<Chain, 'closed'>;
  outlet: Pick<Outlet, 'fail'>;
  tree: Pick<Tree, 'get' | 'closeEveryWatch'>;
  identity: Pick<Identity, 'compare'>;
  gate: Gate;
  retry: RetryArm;
}

export class VaultRoot {
  readonly #deps: VaultRootDeps;
  #lost = false;

  constructor(deps: VaultRootDeps) {
    this.#deps = deps;
  }

  /** True while the vault folder is lost: nothing is emitted or forgotten, every folder counts in
   *  `failed`, flushes are skipped; the retry timer (polling: the next pass) looks for it again. */
  get lost(): boolean {
    return this.#lost;
  }

  /** May `folder` not be looked at (`self`: the vault folder always may, being how it is found
   *  again) or below (`below`)? */
  blocks(folder: Folder, scope: 'self' | 'below'): boolean {
    return this.#lost && (scope === 'below' || folder.rel !== '');
  }

  /** The vault folder is gone: everything known is kept, every watch closed, reported once; the
   *  first look for it comes after `firstRetryMs`. */
  lose(error: unknown): void {
    const { chain, outlet, tree, retry } = this.#deps;
    if (chain.closed) return;
    const found = !this.#lost;
    if (found) {
      this.#lost = true;
      outlet.fail(error);
    }
    tree.closeEveryWatch();
    if (found) retry.soon(this.#deps.firstRetryMs);
    else retry.arm();
  }

  /** A listing of `folder` was confirmed: for the vault folder, it is found again. */
  listingConfirmed(folder: Folder): void {
    if (folder.rel === '') this.#lost = false;
  }

  /** Opening a watch, `folder`'s path showed no directory (`notThere`): for the vault folder, it is
   *  lost here, before anything below it is read (true). False for any other folder. */
  noFolderAt(folder: Folder, notThere: unknown): boolean {
    if (folder.rel !== '') return false;
    folder.identity = null;
    this.lose(notThere);
    return true;
  }

  /**
   * `folder` answered gone, or is no longer a real directory. The vault folder is lost here. Any
   * other folder is to be dropped only while the vault folder is there as a real directory, and
   * the same one, since every folder below a vault folder that went away answers gone too: one
   * extra `lstat`, on a rare path. A vault path that cannot be examined (another error) leaves the
   * folder as it is, unconfirmed.
   */
  async judgeGone(folder: Folder, error: unknown): Promise<Sealed<GoneVerdict>> {
    const { chain, tree, identity, gate } = this.#deps;
    if (folder.rel === '') {
      this.lose(error);
      return sealed('handled');
    }
    let st: Stats | BigIntStats;
    try {
      st = await this.#lstat();
    } catch (vaultError) {
      if (chain.closed) return sealed('handled');
      if (!isGone(vaultError)) return sealed({ unconfirmed: vaultError });
      this.lose(vaultError);
      return sealed('handled');
    }
    if (chain.closed) return sealed('handled');
    if (!st.isDirectory()) {
      this.lose(error);
      return sealed('handled');
    }
    const vault = tree.get('');
    if (!vault) return sealed('handled'); // never: the vault folder is tracked while open
    const sameness = gate.open(vault, 'tracked', await identity.compare(vault, identityOf(st)));
    if (sameness.kind !== 'seen') return sealed('handled');
    if (sameness.value === 'replaced') {
      // Another vault folder: the whole tree is looked at again, this one included.
      this.#replaced(vault);
      return sealed('handled');
    }
    if (sameness.value !== 'same') {
      this.lose(sameness.value.gone);
      return sealed('handled');
    }
    return sealed('drop');
  }

  /** `folder` is not the folder its watch was opened on. For the vault folder (true): every watch
   *  below may be on the old tree as well, so the whole tree is retried. False for any other. */
  replaced(folder: Folder): boolean {
    if (folder.rel !== '') return false;
    this.#replaced(folder);
    return true;
  }

  /**
   * Events mode, once per retry period: one `lstat` of the vault path, compared with the recorded
   * identity, whether or not anything is due. A vault folder replaced with no event on its watch (a
   * drive mounted again over the folder an unmount left at the vault path, which keeps the watch on
   * the covered folder: inotify(7) sends no event for a mount, as
   * tests/storage/folder-watch-mount.test.ts showed on CI's Linux runner, with tmpfs) is handled as
   * any replaced vault folder; gone, a link or a file loses it, as any other look does. Nothing
   * while it is lost: the retry tick looks for it then.
   */
  async checkPath(): Promise<void> {
    const { chain, tree, identity, gate } = this.#deps;
    const vault = tree.get('');
    if (this.#lost || !vault) return;
    let st: Stats | BigIntStats;
    try {
      st = await this.#lstat();
    } catch (error) {
      if (!chain.closed && isGone(error)) this.lose(error);
      return; // another error: the next look, or the next listing, decides
    }
    if (chain.closed) return;
    if (!st.isDirectory()) {
      this.lose(notAFolder());
      return;
    }
    const sameness = gate.open(vault, 'tracked', await identity.compare(vault, identityOf(st)));
    if (sameness.kind !== 'seen' || sameness.value === 'same') return;
    if (sameness.value === 'replaced') this.#replaced(vault);
    else this.lose(sameness.value.gone);
  }

  /** Polling: a pass starts here. While lost, nothing until an `lstat` shows a real folder at the
   *  vault path. Otherwise one `lstat` of it: gone, a link or a file loses the vault folder there
   *  (reported once), and the pass reads nothing below it; any other error goes on to the
   *  listing, which decides. */
  async passMayStart(): Promise<boolean> {
    if (this.#lost) return this.retryLost();
    let notThere: unknown;
    try {
      if ((await fs.lstat(this.#deps.path)).isDirectory()) return !this.#deps.chain.closed;
      notThere = notAFolder();
    } catch (error) {
      if (!isGone(error)) return !this.#deps.chain.closed;
      notThere = error;
    }
    this.lose(notThere);
    return false;
  }

  /** While lost: is a real directory at the vault path again? Nothing is opened or listed until
   *  one is. */
  async retryLost(): Promise<boolean> {
    try {
      if (!(await fs.lstat(this.#deps.path)).isDirectory()) return false;
    } catch {
      return false; // still gone, or not readable: the next look tries again
    }
    return !this.#deps.chain.closed;
  }

  /** A retry tick that began by finding the vault folder again has listed it (`confirmed`: that
   *  listing was used; false too when the listing threw, even after it had been confirmed: the
   *  tick ends then as well, every watch closed, and the next tick opens them again). Still no
   *  usable folder: what the tick opened is closed again and the tick ends (`stop`). Found:
   *  within an episode this is its resume, and the tick reports one either way (`resumed`: what
   *  changed meanwhile was missed). Null for any other folder or tick. The polling half of this
   *  rule is in `Poll.pass`. */
  afterRetryListing(
    folder: Folder,
    start: TickStart,
    confirmed: boolean,
    episode: boolean,
  ): 'stop' | 'resumed' | null {
    if (start !== 'foundAgain' || folder.rel !== '') return null;
    if (this.#lost || !confirmed) {
      this.#deps.tree.closeEveryWatch();
      return 'stop';
    }
    if (episode) folder.watch = resumeReported(folder.watch);
    return 'resumed';
  }

  #replaced(vault: Folder): void {
    const { tree, retry } = this.#deps;
    tree.closeEveryWatch();
    // Found replaced during its own first listing: the retry timer looks again, not at once.
    if (listedOnce(vault.listing)) {
      vault.listing = vaultFolderReplaced(vault.listing);
      retry.tickNow();
    } else {
      retry.arm();
    }
  }

  /** `lstat` of the vault path: `bigint` in events mode, so its identity can be read. */
  #lstat(): Promise<Stats | BigIntStats> {
    const { path, events } = this.#deps;
    return events ? fs.lstat(path, { bigint: true }) : fs.lstat(path);
  }
}
