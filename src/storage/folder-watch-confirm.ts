/**
 * What a folder turned out to be after a read: a real directory, gone, replaced, or not
 * confirmable; and what follows from each.
 *
 * Owns: no state of its own. It writes a folder's `identity` (its first confirmation), its
 * `listing` (through `Outlet.failListing`) and its parent's `subsToRetry` (a name to try again).
 * May ask: the gate and the folder reads, the identities, the tracked folders (to drop one), the
 * vault folder's rule (`VaultRoot`: a vault-folder case goes there), to report, to arm the retry
 * timer, and to queue a listing of a parent (`relist`).
 * Never: lists a folder or reads below it; decides anything about the vault folder itself.
 */
import type { Mode, Outlet } from './folder-watch-core.ts';
import { isGone, notAFolder, replacedError } from './folder-watch-helpers.ts';
import { type Gate, type Identity, type Reads, type Sealed, sealed } from './folder-watch-look.ts';
import type { RetryArm, VaultRoot } from './folder-watch-root.ts';
import { type Folder, listedOnce } from './folder-watch-state.ts';
import type { Tree } from './folder-watch-tree.ts';

/** What `confirm` decided. `handled`: nothing read may be used, and what was found (a folder
 *  gone, a link or a file in its place, a lost or replaced folder) has been dealt with. */
export type Confirmation = 'real' | 'handled' | 'unconfirmed';

export interface ConfirmDeps {
  mode: Mode;
  gate: Gate;
  reads: Pick<Reads, 'self'>;
  identity: Pick<Identity, 'of' | 'compare'>;
  tree: Pick<Tree, 'drop' | 'parentOf'>;
  outlet: Pick<Outlet, 'fail' | 'failListing'>;
  root: Pick<VaultRoot, 'judgeGone' | 'replaced'>;
  retry: Pick<RetryArm, 'arm'>;
  /** Queues a listing of `folder` (a `rename` event naming `name`). */
  relist(folder: Folder, name: string): void;
}

export class Confirm {
  readonly #deps: ConfirmDeps;

  constructor(deps: ConfirmDeps) {
    this.#deps = deps;
  }

  /**
   * Confirms that `folder` is still the real directory it was, AFTER its contents were read and
   * BEFORE anything read there is recorded, emitted or reported. Every route that reads a
   * folder's contents comes through here: each listing (`survey`: the scan, a flush, a polling
   * pass, a retry), the per-name `lstat`s of a flush for known names, and a watch's `error`. A
   * folder's name came from its parent's listing, and both `readdir(folder)` and
   * `lstat(folder/name)` go through the folder if it was swapped for a link; an `lstat` of the
   * folder itself does not.
   * - `'real'`: what was read may be used.
   * - `'handled'`: what was read is thrown away, and what was found is dealt with: gone, or a
   *   link or a file in its place (see `#vanished`: a folder is dropped, with a `delete` for what
   *   was known under it, watches closed, its failure record gone with it; the root is lost); in
   *   events mode, another folder than the one watched (`replaced`). Also when the folder is no
   *   longer tracked at all.
   * - `'unconfirmed'`: the `lstat` failed with another error. What was read is thrown away and
   *   nothing is deleted; the folder keeps its watch and what was known (a new folder: nothing),
   *   counts in `failed`, the error is reported once, and the retry timer (polling: the next
   *   pass) or its own next event tries again.
   * The vault root is confirmed the same way: a link or a file at the vault path means the vault
   * is not there (it is lost, kept and retried, never followed).
   * Not covered: a swap after this check, and a swap of an ANCESTOR (`lstat` follows links in the
   * middle of a path). Until that ancestor is next listed, and then dropped, what is read below it
   * is used, so paths below it can be reported. And three narrow windows of the same kind, all
   * of a vault folder that is away for a moment and back before the next check: a root that comes
   * back between a folder's "gone" and the `lstat` of the root that follows it (that folder is then
   * dropped, and the listing of its parent queued right after adds it again; polling: the next
   * pass); for a stamped folder (polling mode, and in events mode a folder without a watch),
   * files `lstat`ed while the root is away and the root back before this confirmation (each such
   * file gets a `delete`, and a `create` at the next pass or retry tick, up to `retryMs` later);
   * in events mode, the same for the names the all-known route of a flush `lstat`s.
   * Not covered either: a folder, or an ancestor (the vault folder included), swapped away and
   * back while it is listed. It takes two swaps (away and back) of the folder itself or of any
   * ancestor inside one listing and its confirmation: either both complete before this `lstat`,
   * which then sees the recorded identity, or this `lstat` sees another identity and both
   * re-reads the recorded one, which `Identity.compare` takes as the folder there now. The listing
   * of the folder in between is then used, with creates, updates and deletes for what differs,
   * until the folder's next listing (polling mode: the next pass; events mode: its next listing,
   * or the timed reconcile for the index); for the vault folder, a sub-folder not in the listing
   * in between is dropped and stays unwatched until the vault folder is next listed (the timed
   * reconcile repairs the index, not the watch). A swap away and back that completes before this
   * `lstat` cannot be seen with `readdir` plus `lstat` (Node gives no `fstat` of a folder being
   * listed), so it is not closed. When the folder in between is a real directory inside the
   * vault, that is a correctness limit. When it is a link, swapped in and out within that moment,
   * it is also a visibility one, limited to names and stamps: the names behind the link are taken
   * as entries of the folder and reported as events for that one listing, and their sizes and
   * times can be `lstat`ed (a stamped folder's listing, or the all-known route of a flush), only
   * ever compared; no content is read. Once the folder is back, a path built from those names
   * leads either to nothing or to the folder's own entry of that name, so the index, which reads
   * each through the adapter, finds nothing from behind the link (and the adapter refuses a link
   * out of the vault if one is there again when it reads).
   */
  async confirm(folder: Folder): Promise<Sealed<Confirmation>> {
    const { gate, reads, identity } = this.#deps;
    const look = gate.open(folder, 'tracked', await reads.self(folder));
    if (look.kind === 'off') return sealed('handled');
    if (look.kind === 'failed') {
      if (!isGone(look.error)) {
        this.markUnconfirmed(folder, look.error);
        return sealed('unconfirmed');
      }
      await this.#vanished(folder, look.error);
      return sealed('handled');
    }
    if (!look.value.isDirectory()) {
      await this.#vanished(folder, notAFolder());
      return sealed('handled');
    }
    const fresh = identity.of(look.value);
    if (folder.identity === null) {
      folder.identity = fresh;
      return sealed('real');
    }
    const sameness = gate.open(folder, 'tracked', await identity.compare(folder, fresh));
    if (sameness.kind !== 'seen') return sealed('handled');
    if (sameness.value === 'replaced') {
      this.#replaced(folder);
      return sealed('handled');
    }
    if (sameness.value !== 'same') {
      await this.#vanished(folder, sameness.value.gone);
      return sealed('handled');
    }
    return sealed('real');
  }

  /** A listing of `folder` failed: gone is decided as for a confirmation that finds it gone; any
   *  other error leaves what is known and marks the folder unconfirmed. */
  async listFailed(folder: Folder, error: unknown): Promise<void> {
    if (isGone(error)) await this.#vanished(folder, error);
    else this.markUnconfirmed(folder, error);
  }

  /** What was read in `folder` is not used: it keeps its watch and what is known, counts in
   *  `failed`, the error is reported once, and the next listing of it tries again. Another
   *  reason not to trust a listing ends here too: about the folder itself, in `confirm`; about
   *  what its listing holds, in `Listing.#survey` (where it says how). */
  markUnconfirmed(folder: Folder, error: unknown): void {
    this.#deps.outlet.failListing(folder, error);
    this.#deps.retry.arm();
  }

  /** `folder` is gone, or is no longer a real directory (a file or a link in its place): the
   *  vault folder's rule decides (`judgeGone`). A folder to be dropped is dropped; events mode
   *  then looks for it again, as it may be back already (a vault folder away for a moment): a
   *  folder that had a confirmed listing has its parent listed at once, as for a replaced
   *  folder; one dropped during its own first listing is remembered by its parent and tried
   *  again by the next retry tick, so this cannot cycle. */
  async #vanished(folder: Folder, error: unknown): Promise<void> {
    const { gate, root, tree, mode } = this.#deps;
    const verdict = gate.open(folder, 'tracked', await root.judgeGone(folder, error));
    if (verdict.kind !== 'seen' || verdict.value === 'handled') return;
    if (verdict.value !== 'drop') {
      this.markUnconfirmed(folder, verdict.value.unconfirmed);
      return;
    }
    tree.drop(folder.rel);
    if (mode === 'polling') return;
    if (listedOnce(folder.listing)) this.#relistParent(folder.rel);
    else this.#retryWithParent(folder.rel, error);
  }

  /** The folder at `folder.abs` is not the one its watch was opened on (events mode). A folder
   *  found replaced during its own first listing is not looked at again at once (`listedOnce`):
   *  a sub-folder is remembered by its parent, which the next retry tick lists again
   *  (`#retryWithParent`); the vault folder waits for the retry timer. */
  #replaced(folder: Folder): void {
    if (this.#deps.root.replaced(folder)) return;
    this.#deps.tree.drop(folder.rel);
    if (listedOnce(folder.listing)) this.#relistParent(folder.rel);
    else this.#retryWithParent(folder.rel, replacedError());
  }

  /** A sub-folder dropped during its own first listing: its parent remembers the name, reports
   *  it once, and is listed again by the next retry tick (`subsToRetry`). */
  #retryWithParent(rel: string, error: unknown): void {
    const [parent, name] = this.#deps.tree.parentOf(rel);
    if (!parent || parent.subsToRetry.has(name)) return;
    parent.subsToRetry.add(name);
    this.#deps.outlet.fail(error);
    this.#deps.retry.arm();
  }

  /** Queues a listing of the parent of `rel`, a folder just dropped: if a folder is there now,
   *  that listing adds it, with its own watch and `create`s. */
  #relistParent(rel: string): void {
    const [parent, name] = this.#deps.tree.parentOf(rel);
    if (parent) this.#deps.relist(parent, name);
  }
}
