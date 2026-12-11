/**
 * Listing a folder and bringing what is recorded of it in line with that listing: the initial
 * scan, a sub-folder added with everything below it, a refresh (a flush's, a retry's or a
 * polling pass's) and what it creates, updates, forgets and drops.
 *
 * Owns: no state of its own. It writes a folder's `files`, `subs`, `stamps`, `listing` (a
 * confirmed one), `reported.entries`, and `subsToRetry` (a name confirmed back, or no longer
 * listed as a folder).
 * May ask: the gate and the folder reads, the identities, the tracked folders, the confirmation
 * (every listing is confirmed before it is used), the watches (a new folder is watched before it
 * is listed), the vault folder's rule (its confirmed listing finds it again), and to report.
 * Never: takes a new name from anything but a folder's confirmed listing; walks into a link.
 */

import type { Confirm } from './folder-watch-confirm.ts';
import type { Chain, Mode, Outlet } from './folder-watch-core.ts';
import { childRel, isWatchIgnoredPath, type Kind } from './folder-watch-helpers.ts';
import {
  type Gate,
  type Identity,
  type Reads,
  type Sealed,
  type Step,
  sealed,
} from './folder-watch-look.ts';
import type { VaultRoot } from './folder-watch-root.ts';
import { type Folder, handleOf, listingConfirmed } from './folder-watch-state.ts';
import { dropStamps, setStamp, type Tree } from './folder-watch-tree.ts';
import type { Watches } from './folder-watch-watches.ts';

/** A folder's listing and, for a stamped folder, its files' stamps, used only once confirmed. */
interface Survey {
  listing: Map<string, Kind>;
  /** null when the folder is not stamped (`Tree.stamping`); else a stamp per readable file, null
   *  for an unreadable one, no entry for a file that is gone or no longer a regular file. */
  stamps: Map<string, string | null> | null;
  /** Files whose `lstat` had failed (and was reported) and that this listing found again. */
  recovered: Set<string>;
}

export interface ListingDeps {
  mode: Mode;
  chain: Pick<Chain, 'closed'>;
  gate: Gate;
  reads: Pick<Reads, 'list' | 'stampAll' | 'probe'>;
  identity: Pick<Identity, 'compare'>;
  tree: Pick<Tree, 'add' | 'get' | 'drop' | 'parentOf' | 'stamping'>;
  outlet: Pick<Outlet, 'emit' | 'fail' | 'failEntry'>;
  confirm: Pick<Confirm, 'confirm' | 'listFailed'>;
  watches: Pick<Watches, 'open'>;
  root: Pick<VaultRoot, 'listingConfirmed'>;
}

export class Listing {
  readonly #deps: ListingDeps;

  constructor(deps: ListingDeps) {
    this.#deps = deps;
  }

  /** The initial scan: the whole tree, watched and recorded, nothing emitted. */
  async scan(): Promise<void> {
    try {
      await this.#add('', false);
    } catch (error) {
      this.#deps.outlet.fail(error);
    }
  }

  /** List `folder` and, once that listing is confirmed, bring it in line. False when the listing
   *  was not used. A throw while it is brought in line propagates. A folder that is watched
   *  again and still kept stamps (the tick that reopened its watch could not use its listing)
   *  has had them compared by this listing: from now on its watch says what changes, so they are
   *  dropped, whether a tick or a flush made the listing. A folder without a watch (or polling
   *  mode) keeps them: they are how it is compared. */
  async refresh(folder: Folder, queued: Set<string | null>): Promise<Sealed<boolean>> {
    const { gate } = this.#deps;
    const surveyed = gate.open(folder, 'self', await this.#survey(folder));
    if (surveyed.kind !== 'seen' || !surveyed.value) return sealed(false);
    const { listing, stamps, recovered } = surveyed.value;
    await gate.steps(folder, 'below', [
      () => this.#reconcile(folder, listing, stamps, queued, recovered),
      // Its own step: the check before it stops a refresh whose reconcile found the vault folder
      // lost (or the folder dropped) from dropping the stamps.
      () => {
        if (folder.stamps && handleOf(folder.watch)) dropStamps(folder);
      },
    ]);
    return sealed(true);
  }

  /** Events mode: is the known sub-folder `name` of `folder` another folder than the one watched
   *  (`identity`: what an `lstat` of it says now)? If so it is dropped (`delete`s, watches
   *  closed), and the caller's listing adds it again. */
  async dropIfReplaced(
    folder: Folder,
    name: string,
    identity: string | null,
  ): Promise<Sealed<boolean>> {
    const { gate, tree } = this.#deps;
    const child = tree.get(childRel(folder.rel, name));
    if (!child) return sealed(false);
    const sameness = gate.open(
      child,
      'tracked',
      await this.#deps.identity.compare(child, identity),
    );
    // Gone on the re-read: the caller's listing decides.
    if (sameness.kind !== 'seen' || sameness.value !== 'replaced') return sealed(false);
    tree.drop(child.rel);
    return sealed(true);
  }

  /** A known file of `folder` is gone: forgotten, with its stamp and its failure mark, and
   *  reported deleted. */
  forgetFile(folder: Folder, name: string): void {
    folder.files.delete(name);
    folder.stamps?.delete(name);
    folder.reported.entries.delete(name);
    this.#deps.outlet.emit('delete', childRel(folder.rel, name));
  }

  /** Watch, then list, record the files and add the sub-folders; `announce` emits `create`s. A
   *  folder whose listing cannot be confirmed stays recorded, empty and watched (`#survey`). */
  async #add(rel: string, announce: boolean): Promise<void> {
    const { chain, gate, tree, watches, outlet } = this.#deps;
    if (chain.closed) return;
    const folder = tree.add(rel);
    const opening = gate.open(folder, 'self', await watches.open(folder));
    if (opening.kind !== 'seen' || opening.value === 'lost') return;
    const surveyed = gate.open(folder, 'self', await this.#survey(folder));
    if (surveyed.kind !== 'seen' || !surveyed.value) return;
    const { listing, stamps } = surveyed.value;
    await gate.steps(
      folder,
      'below',
      [...listing].map(([name, kind]) => () => {
        const entryRel = childRel(rel, name);
        if (kind === 'dir') {
          folder.subs.add(name);
          return this.#add(entryRel, announce);
        }
        const stamp = stamps ? stamps.get(name) : null;
        if (stamps && (stamp === undefined || stamp === null)) return;
        folder.files.add(name);
        if (stamp) setStamp(folder, name, stamp);
        if (announce) outlet.emit('create', entryRel);
      }),
    );
  }

  /**
   * Lists `folder` (ignored names and links left out), `lstat`s its files if it is stamped, then
   * confirms the folder. Null when nothing read may be used; the failure, or what the
   * confirmation found, has been dealt with then. Errors of single files are reported only once
   * the folder is confirmed, so nothing read through a link is reported either.
   */
  async #survey(folder: Folder): Promise<Sealed<Survey | null>> {
    const { gate, reads, tree, confirm, root, outlet } = this.#deps;
    const entries = gate.open(folder, 'self', await reads.list(folder));
    if (entries.kind === 'off') return sealed(null);
    if (entries.kind === 'failed') {
      await confirm.listFailed(folder, entries.error);
      return sealed(null);
    }
    const listing = new Map<string, Kind>();
    for (const entry of entries.value) {
      if (isWatchIgnoredPath(childRel(folder.rel, entry.name))) continue;
      if (entry.isFile()) listing.set(entry.name, 'file');
      else if (entry.isDirectory()) listing.set(entry.name, 'dir');
    }
    const files = [...listing].filter(([, kind]) => kind === 'file').map(([name]) => name);
    const stamped = gate.open(
      folder,
      'self',
      await (tree.stamping(folder) ? reads.stampAll(folder, files) : sealed(null)),
    );
    if (stamped.kind !== 'seen') return sealed(null);
    const confirmed = gate.open(folder, 'tracked', await confirm.confirm(folder));
    if (confirmed.kind !== 'seen' || confirmed.value !== 'real') return sealed(null);
    // A new reason not to trust a listing, found in what it holds, is decided here, before the
    // listing is recorded as confirmed: report it with `await confirm.listFailed(folder, error)`
    // and return `sealed(null)`. The error must not say gone: `listFailed` reads ENOENT and ENOTDIR
    // as a folder that went away (it drops the folder, or loses the vault folder).
    folder.listing = listingConfirmed(folder.listing);
    // Added and confirmed: back, not a name to try again.
    const [parent, name] = tree.parentOf(folder.rel);
    parent?.subsToRetry.delete(name);
    root.listingConfirmed(folder);
    const probes = stamped.value;
    const recovered = new Set<string>();
    if (!probes) return sealed({ listing, stamps: null, recovered });
    folder.stamps ??= new Map(); // stamped from now on (polling mode: always)
    const stamps = new Map<string, string | null>();
    for (const [name, probe] of probes) {
      if (probe.state === 'error') {
        // This file only: reported once, its state left as it was.
        outlet.failEntry(folder, name, probe.error);
        stamps.set(name, null);
      } else if (probe.state === 'found') {
        if (folder.reported.entries.delete(name)) recovered.add(name);
        if (probe.kind === 'file') stamps.set(name, probe.stamp);
      }
    }
    return sealed({ listing, stamps, recovered });
  }

  /**
   * Brings `folder` in line with a fresh, confirmed listing. `stamps` (a stamped folder) decides
   * `update`s from stamp changes; `queued` (events) names the known files an event mentioned, and
   * decides for a known file with no stamp recorded yet (events mode: the folder had a watch),
   * whose stamp is then recorded.
   */
  #reconcile(
    folder: Folder,
    listing: Map<string, Kind>,
    stamps: Map<string, string | null> | null,
    queued: Set<string | null>,
    recovered: ReadonlySet<string>,
  ): Promise<void> {
    const { gate, tree, mode } = this.#deps;
    // An entry that is no longer listed has no failure left to remember, and a sub-folder to
    // try again that is no longer listed as one has nothing left to try.
    for (const name of [...folder.reported.entries]) {
      if (!listing.has(name)) folder.reported.entries.delete(name);
    }
    for (const name of [...folder.subsToRetry]) {
      if (listing.get(name) !== 'dir') folder.subsToRetry.delete(name);
    }
    const steps: Step[] = [];
    if (mode === 'events' && queued.size > 0) {
      steps.push(() => this.#dropReplacedSubs(folder, listing, queued));
    }
    for (const [name, kind] of listing) {
      steps.push(() => {
        if (kind === 'file') {
          this.#reconcileFile(folder, name, stamps, queued, recovered.has(name));
        } else if (!folder.subs.has(name)) {
          folder.subs.add(name);
          return this.#add(childRel(folder.rel, name), true);
        }
      });
    }
    steps.push(() => {
      for (const name of [...folder.files]) {
        if (stamps?.get(name) === null) continue;
        if (listing.get(name) !== 'file' || (stamps && !stamps.has(name))) {
          this.forgetFile(folder, name);
        }
      }
      for (const name of [...folder.subs]) {
        if (listing.get(name) !== 'dir') tree.drop(childRel(folder.rel, name));
      }
    });
    return gate.steps(folder, 'below', steps);
  }

  /** Events mode: a known sub-folder an event named (every one, for a nameless event) may have
   *  been replaced by another of the same name; one `lstat` each tells. A replaced one is
   *  dropped here and added again by `#reconcile`'s listing steps. */
  #dropReplacedSubs(
    folder: Folder,
    listing: Map<string, Kind>,
    queued: Set<string | null>,
  ): Promise<void> {
    const { gate, reads } = this.#deps;
    const named = [...folder.subs].filter(
      (name) => listing.get(name) === 'dir' && (queued.has(name) || queued.has(null)),
    );
    return gate.steps(
      folder,
      'below',
      named.map((name) => async () => {
        const probe = gate.open(folder, 'below', await reads.probe(folder, name));
        if (probe.kind !== 'seen') return;
        const found = probe.value;
        if (found.state === 'found' && found.kind === 'dir') {
          await this.dropIfReplaced(folder, name, found.identity);
        }
      }),
    );
  }

  /** One listed file of a confirmed listing: new (`create`), changed (an event named it, or its
   *  stamp moved: `update`), or unchanged (a first stamp is recorded, not compared). A file whose
   *  `lstat` had failed (reported) and that is found again without a stamp recorded before the
   *  failure counts as changed: nothing shows what it was meanwhile. */
  #reconcileFile(
    folder: Folder,
    name: string,
    stamps: Map<string, string | null> | null,
    queued: Set<string | null>,
    recovered: boolean,
  ): void {
    // `stamp`: what an `lstat` of it shows now, for a stamped folder; null when none is kept.
    const stamp = stamps ? stamps.get(name) : null;
    if (stamps && (stamp === undefined || stamp === null)) return;
    const rel = childRel(folder.rel, name);
    const recorded = folder.stamps?.get(name);
    if (!folder.files.has(name)) {
      folder.files.add(name);
      if (stamp) setStamp(folder, name, stamp);
      this.#deps.outlet.emit('create', rel);
    } else if (
      queued.has(name) ||
      (stamp && recorded !== undefined && recorded !== stamp) ||
      (stamp && recorded === undefined && recovered)
    ) {
      // An event named it, its stamp moved, or it was unreadable with no stamp to compare.
      if (stamp) setStamp(folder, name, stamp);
      this.#deps.outlet.emit('update', rel);
    } else if (stamp && recorded !== stamp) {
      setStamp(folder, name, stamp); // its first stamp: recorded, not compared
    }
  }
}
