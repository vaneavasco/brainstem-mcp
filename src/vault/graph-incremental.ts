/**
 * The incremental link tables (`new VaultGraph(index)`, the default): after one full build they
 * are kept up to date by applying only the paths that changed (ADR 0010). Owns everything that
 * takes: the pending changed paths and the notification count, the entry seen per note, the
 * per-source dependency records and their interned tokens, each note's resolutions and each
 * target's sources (backlink records are built on request from those two), the members of keys
 * several paths share, and `applyPending` with its helpers.
 *
 * It must never decide when to update or rebuild (that is `VaultGraph.ensureFresh`, which reads
 * `overflowed` and `notificationCount` from here), never touch the tag tables (`applyPending`
 * only returns that they need a rebuild; `VaultGraph.ensureFresh` marks them stale), and never
 * resolve a link any other way than through
 * `NameTables.resolve` with the lookup `lookupOf` gave: a link's dependency record holds exactly
 * the tokens of that lookup. Its result after any sequence of changes equals a full rebuild of
 * the reference tables (graph-reference.ts).
 */
import { baseName } from '../storage/path-policy.ts';
import type { FrontmatterIndex, IndexChange, IndexEntry } from './frontmatter-index.ts';
import { assetTokens, lookupOf, norm, noteTokens, stripMd, tokensOf } from './graph-lookup.ts';
import { NameTables } from './graph-names.ts';
import type { Anchor, Backlink, LinkTables, Resolution, ResolvedLink } from './graph-types.ts';
import { frontmatterTags, type LinkRef } from './note-parse.ts';

/** More changed paths than this between two queries: the graph rebuilds instead of updating. */
export const MAX_INCREMENTAL_CHANGES = 2_000;

/** The intern table is rebuilt from the dependency records once it holds more than this many
 *  times its size at the last rebuild (and more than `INTERN_FLOOR`). */
export const INTERN_SLACK = 2;
export const INTERN_FLOOR = 10_000;

/** Up to this many sources a target keeps them in an exact-size array; above it, in a Set. */
export const SOURCE_SET_THRESHOLD = 8;

/** The one resolution every unresolved link shares. */
const UNRESOLVED: Resolution = Object.freeze({ status: 'unresolved' });
/** The resolutions of a note without links. */
const NO_RESOLUTIONS: readonly Resolution[] = Object.freeze([]);

export class IncrementalLinks implements LinkTables {
  private readonly index: FrontmatterIndex;
  private readonly names: NameTables;
  /** Set by the first `rebuild`: this unit's copy of `VaultGraph`'s `builtVersion >= 0` (see the
   *  invariant at `VaultGraph.ensureFresh`). Until then `onChange` only counts. */
  private built = false;

  private pendingNotes = new Set<string>();
  private pendingAssets = new Set<string>();
  private notifications = 0;
  private overflow = false;
  /** The entry the graph last processed per note: entries are immutable, so this is also what
   *  the headings, block ids and tags were when the graph last looked.
   *
   *  Memory: a note replaced in the index since the last update keeps its old entry reachable
   *  here until the next query applies the change. That is at most one old entry per pending
   *  path, and the pending paths are capped at `MAX_INCREMENTAL_CHANGES` (2,000): one more and
   *  `onChange` sets `overflow` and calls `release()`, which drops this map with every other
   *  table. Nothing reads them between the overflow and the rebuild that follows it:
   *  `onChange` returns at `overflow` before touching any table; every `VaultGraph` query and
   *  `refresh()` passes `ensureFresh`/`fullRebuild` first, and with `overflow` set that is a full
   *  `rebuild()`, which replaces every table; `overflowed` and `notificationCount` read only
   *  the two counters. */
  private seen = new Map<string, IndexEntry>();
  private knownAssets = new Set<string>();
  /** Per source note, the distinct (interned) lookup tokens its links depend on. */
  private deps = new Map<string, string[]>();
  /** Shares one string per distinct token across the dependency records. Pruned in
   *  `pruneInterned`: tokens of links that no longer exist would otherwise accumulate. */
  private interned = new Map<string, string>();
  /** Size of `interned` right after it was last rebuilt (a full rebuild or a prune): what the
   *  growth check compares with, so deciding whether to prune is O(1) per update. */
  private internBaseline = 0;
  /** Keys with more than one path (paths differing only in letter case): all the members. */
  private noteKeyMembers = new Map<string, Set<string>>();
  private assetKeyMembers = new Map<string, Set<string>>();

  /** Per note, what each link of its `seen` entry resolved to, index-aligned with `links` and
   *  sized to fit. A link resolved without an anchor holds its target's shared resolution, an
   *  unresolved one `UNRESOLVED` (both frozen); anchored and ambiguous links hold their own. */
  private outgoingByPath = new Map<string, readonly Resolution[]>();
  /** target -> the notes whose resolutions point at it, and how many links that is. With
   *  `outgoingByPath` and `seen`, the only record of backlinks in this mode: `backlinks()` builds
   *  the list on request, and nothing caches it (a cached list would hold a record per link
   *  again). */
  private backlinksBySource = new Map<string, TargetBacklinks>();
  /** Note paths in code-unit order (index.all() order). Set by each full rebuild; recomputed
   *  lazily once a note was added or removed (`pathsStale`). */
  private paths: string[] = [];
  private pathsStale = false;

  constructor(index: FrontmatterIndex) {
    this.index = index;
    this.names = new NameTables(index);
    // The subscription lives as long as the index does; one graph lives as long as its index.
    index.subscribe((change) => this.onChange(change));
  }

  /** More paths changed than `MAX_INCREMENTAL_CHANGES` since the last build or update. */
  get overflowed(): boolean {
    return this.overflow;
  }

  /** Index notifications received since the last build or update. */
  get notificationCount(): number {
    return this.notifications;
  }

  private onChange(change: IndexChange): void {
    this.notifications += 1;
    if (this.overflow || !this.built) return;
    for (const p of change.notes) this.pendingNotes.add(p);
    for (const p of change.assets) this.pendingAssets.add(p);
    if (this.pendingNotes.size + this.pendingAssets.size > MAX_INCREMENTAL_CHANGES) {
      this.overflow = true;
      this.pendingNotes.clear();
      this.pendingAssets.clear();
      this.release();
    }
  }

  /**
   * Drops every table the next full rebuild recomputes, so replaced entries (through `seen`) and
   * their links (through the link tables) are not held while no query comes. Only after an
   * overflow: see `seen` for why nothing reads them before that rebuild.
   */
  private release(): void {
    this.seen = new Map();
    this.knownAssets = new Set();
    this.deps = new Map();
    this.interned = new Map();
    this.internBaseline = 0;
    this.noteKeyMembers = new Map();
    this.assetKeyMembers = new Map();
    this.outgoingByPath = new Map();
    this.backlinksBySource = new Map();
    this.paths = [];
    this.pathsStale = false;
    this.names.reset();
  }

  rebuild(entries: readonly IndexEntry[]): void {
    this.paths = entries.map((e) => e.path);
    this.pathsStale = false;
    this.seen = new Map(entries.map((e) => [e.path, e]));
    this.knownAssets = new Set(this.index.assets());
    this.deps = new Map();
    this.interned = new Map();
    this.backlinksBySource = new Map();
    this.noteKeyMembers = new Map();
    this.assetKeyMembers = new Map();

    const names = this.names;
    names.reset();
    for (const entry of entries) {
      const pathKey = norm(stripMd(entry.path));
      trackCollision(this.noteKeyMembers, pathKey, names.notesByPath, entry.path);
      names.notesByPath.set(pathKey, entry.path);
      // `pushToList` starts a list as `[path]` (room for one), where `?? []` then `push` would
      // reserve 17 slots: most base names are unique, so that is about 128 bytes per note.
      pushToList(names.notesByBase, norm(stripMd(baseName(entry.path))), entry.path);
    }
    for (const assetPath of this.index.assets()) {
      const pathKey = norm(assetPath);
      trackCollision(this.assetKeyMembers, pathKey, names.assetsByPath, assetPath);
      names.assetsByPath.set(pathKey, assetPath);
      pushToList(names.assetsByBase, norm(baseName(assetPath)), assetPath);
    }

    this.outgoingByPath = new Map();
    for (const entry of entries) this.resolveSource(entry);
    this.internBaseline = this.interned.size;

    this.built = true;
    this.pendingNotes.clear();
    this.pendingAssets.clear();
    this.notifications = 0;
    this.overflow = false;
  }

  resolve(target: string, fromPath: string, anchor?: Anchor): Resolution {
    return this.names.resolve(target, fromPath, anchor);
  }

  /** Built on request: the records are not stored. */
  outgoing(path: string): ResolvedLink[] | undefined {
    const resolutions = this.outgoingByPath.get(path);
    if (!resolutions) return undefined;
    const links = this.linksOf(path) as readonly LinkRef[];
    return resolutions.map((resolution, i) => ({ link: links[i] as LinkRef, resolution }));
  }

  linksOf(path: string): readonly LinkRef[] | undefined {
    return this.outgoingByPath.has(path) ? this.seen.get(path)?.links : undefined;
  }

  resolutionsOf(path: string): readonly Resolution[] | undefined {
    return this.outgoingByPath.get(path);
  }

  /** Ordered by source path (code units), then link position. Built on each call: the sources
   *  sorted, then each source's links whose resolution points here. */
  backlinks(path: string): Backlink[] {
    const list: Backlink[] = [];
    for (const source of this.backlinkSources(path)) {
      const links = this.linksOf(source) as readonly LinkRef[];
      const resolutions = this.outgoingByPath.get(source) as readonly Resolution[];
      for (let i = 0; i < resolutions.length; i += 1) {
        const r = resolutions[i] as Resolution;
        if (r.status === 'resolved' && r.path === path) {
          list.push({ source, link: links[i] as LinkRef });
        }
      }
    }
    return list;
  }

  backlinkCount(path: string): number {
    return this.backlinksBySource.get(path)?.count ?? 0;
  }

  backlinkSources(path: string): string[] {
    const sources = this.backlinksBySource.get(path)?.sources;
    if (sources === undefined) return [];
    if (typeof sources === 'string') return [sources];
    return [...sources].sort();
  }

  foreignBacklinkCount(path: string): number {
    const record = this.backlinksBySource.get(path);
    if (!record) return 0;
    if (!hasSource(record, path)) return record.count;
    let own = 0;
    for (const r of this.outgoingByPath.get(path) ?? []) {
      if (r.status === 'resolved' && r.path === path) own += 1;
    }
    return record.count - own;
  }

  entryPaths(): string[] {
    if (this.pathsStale) {
      this.paths = [...this.outgoingByPath.keys()].sort();
      this.pathsStale = false;
    }
    return this.paths;
  }

  /**
   * Applies the paths that changed since the last build or update; the result equals a full
   * rebuild. Returns true when the tag tables need a rebuild (a note was added or removed, or a
   * changed note's tags differ).
   */
  applyPending(): boolean {
    let tagsChanged = false;
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    for (const path of this.pendingNotes) {
      const now = this.index.get(path);
      const was = this.seen.get(path);
      if (!was && now) added.push(path);
      else if (was && !now) removed.push(path);
      else if (was && now && was !== now) changed.push(path);
    }
    const addedAssets: string[] = [];
    const removedAssets: string[] = [];
    // Removed and added again (a rename onto itself): its place in the index's order moved, which
    // decides which of several same-key assets a full rebuild keeps.
    const reorderedAssets: string[] = [];
    for (const path of this.pendingAssets) {
      const now = this.index.hasAsset(path);
      const was = this.knownAssets.has(path);
      if (now && !was) addedAssets.push(path);
      else if (!now && was) removedAssets.push(path);
      else if (now && was && this.assetKeyMembers.has(norm(path))) reorderedAssets.push(path);
    }

    const dirty = new Set<string>();
    const tokens = new Set<string>();

    // Anchored links resolving to a note whose headings or block ids changed.
    for (const path of changed) {
      const was = this.seen.get(path) as IndexEntry;
      const now = this.index.get(path) as IndexEntry;
      if (!sameAnchors(was, now)) {
        const sources = this.backlinksBySource.get(path)?.sources ?? [];
        for (const source of typeof sources === 'string' ? [sources] : sources) {
          if (this.linksAnchoredTo(source, path)) dirty.add(source);
        }
      }
      if (!sameTags(was, now)) tagsChanged = true;
    }

    for (const path of removed) {
      this.dropContributions(path);
      this.outgoingByPath.delete(path);
      this.deps.delete(path);
      this.seen.delete(path);
      this.removeNoteName(path);
      for (const t of noteTokens(path, baseName(path))) tokens.add(t);
    }
    for (const path of added) {
      this.seen.set(path, this.index.get(path) as IndexEntry);
      this.addNoteName(path);
      for (const t of noteTokens(path, baseName(path))) tokens.add(t);
      dirty.add(path);
    }
    if (added.length > 0 || removed.length > 0) {
      tagsChanged = true;
      this.pathsStale = true;
    }
    for (const path of changed) dirty.add(path);

    const touchedAssetKeys = new Set<string>();
    for (const path of removedAssets) {
      this.knownAssets.delete(path);
      this.removeAssetName(path, touchedAssetKeys);
      for (const t of assetTokens(path, baseName(path))) tokens.add(t);
    }
    for (const path of addedAssets) {
      this.knownAssets.add(path);
      this.addAssetName(path, touchedAssetKeys);
      for (const t of assetTokens(path, baseName(path))) tokens.add(t);
    }
    for (const path of reorderedAssets) {
      touchedAssetKeys.add(norm(path));
      for (const t of assetTokens(path, baseName(path))) tokens.add(t);
    }
    this.settleAssetKeys(touchedAssetKeys);

    if (tokens.size > 0) {
      for (const [source, record] of this.deps) {
        if (record.some((t) => tokens.has(t))) dirty.add(source);
      }
    }

    for (const source of dirty) {
      const entry = this.index.get(source);
      if (!entry) continue;
      this.dropContributions(source);
      this.seen.set(source, entry);
      this.resolveSource(entry);
    }
    this.pruneInterned();

    this.pendingNotes.clear();
    this.pendingAssets.clear();
    this.notifications = 0;
    return tagsChanged;
  }

  /**
   * Resolves one note's links against the current tables, stores them with the note's
   * lookup-token record and adds its contributions to the targets' backlinks.
   */
  private resolveSource(entry: IndexEntry): void {
    const tokens = new Set<string>();
    const resolutions =
      entry.links.length === 0
        ? NO_RESOLUTIONS
        : entry.links.map((link) => {
            const lk = lookupOf(link.target);
            for (const t of tokensOf(lk)) tokens.add(this.intern(t));
            const anchor = { heading: link.heading, block: link.block };
            return this.shared(this.names.resolve(link.target, entry.path, anchor, lk));
          });
    this.outgoingByPath.set(entry.path, resolutions);
    this.deps.set(entry.path, [...tokens]);
    for (const r of resolutions) {
      if (r.status !== 'resolved') continue;
      const record = this.backlinksBySource.get(r.path) as TargetBacklinks;
      record.count += 1;
      addSource(record, entry.path);
    }
  }

  /**
   * The shared frozen object for an unresolved link or a link resolved without an anchor; any
   * other resolution as it is. A resolved one makes sure its target has a backlink record (the
   * caller adds this source and the link to it), which holds the target's shared object.
   */
  private shared(r: Resolution): Resolution {
    if (r.status === 'unresolved') return UNRESOLVED;
    if (r.status !== 'resolved') return r;
    let record = this.backlinksBySource.get(r.path);
    if (!record) {
      record = { sources: [], count: 0, plain: undefined };
      this.backlinksBySource.set(r.path, record);
    }
    if (r.anchorFound !== undefined) return r;
    record.plain ??= Object.freeze(r);
    return record.plain;
  }

  /** Whether one of the source's links with a heading or block anchor resolves to `target`. */
  private linksAnchoredTo(source: string, target: string): boolean {
    const links = this.linksOf(source) ?? [];
    const resolutions = this.outgoingByPath.get(source) ?? [];
    for (let i = 0; i < resolutions.length; i += 1) {
      const r = resolutions[i] as Resolution;
      const link = links[i] as LinkRef;
      if (r.status === 'resolved' && r.path === target && (link.heading || link.block)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Rebuilds the intern table from the tokens the dependency records hold once it has grown to
   * more than `INTERN_SLACK` times that many (and past `INTERN_FLOOR`). Safe at any time:
   * interning only saves memory, tokens are always compared by value, and the records keep the
   * very strings the new table is made of, so sharing is preserved.
   */
  private pruneInterned(): void {
    if (this.interned.size <= Math.max(INTERN_FLOOR, INTERN_SLACK * this.internBaseline)) return;
    const live = new Map<string, string>();
    for (const record of this.deps.values()) for (const t of record) live.set(t, t);
    this.interned = live;
    this.internBaseline = live.size;
  }

  private intern(token: string): string {
    const known = this.interned.get(token);
    if (known !== undefined) return known;
    this.interned.set(token, token);
    return token;
  }

  /** Removes one source's contributions to its targets' backlinks. */
  private dropContributions(source: string): void {
    for (const r of this.outgoingByPath.get(source) ?? []) {
      if (r.status !== 'resolved') continue;
      const record = this.backlinksBySource.get(r.path);
      if (!record) continue;
      record.count -= 1;
      // The last link: the record goes, with the shared resolution no other link holds now.
      if (record.count === 0) this.backlinksBySource.delete(r.path);
      else removeSource(record, source);
    }
  }

  private addNoteName(path: string): void {
    const names = this.names;
    const key = norm(stripMd(path));
    const existing = names.notesByPath.get(key);
    const members = this.noteKeyMembers.get(key);
    if (members) {
      members.add(path);
      names.notesByPath.set(key, maxOf(members));
    } else if (existing !== undefined && existing !== path) {
      const pair = new Set([existing, path]);
      this.noteKeyMembers.set(key, pair);
      names.notesByPath.set(key, maxOf(pair));
    } else {
      names.notesByPath.set(key, path);
    }
    pushToList(names.notesByBase, norm(stripMd(baseName(path))), path);
  }

  private removeNoteName(path: string): void {
    const names = this.names;
    const key = norm(stripMd(path));
    const members = this.noteKeyMembers.get(key);
    if (members) {
      members.delete(path);
      if (members.size <= 1) this.noteKeyMembers.delete(key);
      const [only] = members;
      if (only !== undefined) {
        names.notesByPath.set(key, members.size === 1 ? only : maxOf(members));
      }
    } else if (names.notesByPath.get(key) === path) {
      names.notesByPath.delete(key);
    }
    removeFromList(names.notesByBase, norm(stripMd(baseName(path))), path);
  }

  private addAssetName(path: string, touched: Set<string>): void {
    const names = this.names;
    const key = norm(path);
    touched.add(key);
    const existing = names.assetsByPath.get(key);
    const members = this.assetKeyMembers.get(key);
    if (members) members.add(path);
    else if (existing !== undefined && existing !== path) {
      this.assetKeyMembers.set(key, new Set([existing, path]));
    } else names.assetsByPath.set(key, path);
    pushToList(names.assetsByBase, norm(baseName(path)), path);
  }

  private removeAssetName(path: string, touched: Set<string>): void {
    const names = this.names;
    const key = norm(path);
    touched.add(key);
    const members = this.assetKeyMembers.get(key);
    if (members) members.delete(path);
    else if (names.assetsByPath.get(key) === path) names.assetsByPath.delete(key);
    removeFromList(names.assetsByBase, norm(baseName(path)), path);
  }

  /** A full rebuild keeps, per key, the asset last in the index's own (insertion) order. */
  private settleAssetKeys(keys: Set<string>): void {
    for (const key of keys) {
      const members = this.assetKeyMembers.get(key);
      if (!members) continue;
      if (members.size <= 1) {
        this.assetKeyMembers.delete(key);
        const [only] = members;
        if (only !== undefined) this.names.assetsByPath.set(key, only);
        else this.names.assetsByPath.delete(key);
        continue;
      }
      let last: string | undefined;
      for (const a of this.index.assets()) if (members.has(a)) last = a;
      if (last !== undefined) this.names.assetsByPath.set(key, last);
    }
  }
}

/** One target's backlinks, without a record per link. */
interface TargetBacklinks {
  /** The notes linking to the target: one as a string, up to `SOURCE_SET_THRESHOLD` in an
   *  exact-size array, more in a Set. Empty (`[]`) only between `shared` creating the record and
   *  `resolveSource` adding the first source. */
  sources: string | string[] | Set<string>;
  /** Links resolving to the target, over all its sources. */
  count: number;
  /** The frozen resolution every link to the target without an anchor shares; made on first
   *  use. */
  plain: Resolution | undefined;
}

function hasSource(record: TargetBacklinks, source: string): boolean {
  const s = record.sources;
  if (typeof s === 'string') return s === source;
  return Array.isArray(s) ? s.includes(source) : s.has(source);
}

/** Adds a source once (a note with several links to the target is one source). O(threshold). */
function addSource(record: TargetBacklinks, source: string): void {
  const s = record.sources;
  if (typeof s === 'string') {
    if (s !== source) record.sources = [s, source];
  } else if (Array.isArray(s)) {
    if (s.includes(source)) return;
    if (s.length === 0) record.sources = source;
    else if (s.length < SOURCE_SET_THRESHOLD) record.sources = [...s, source];
    else record.sources = new Set([...s, source]);
  } else {
    s.add(source);
  }
}

/**
 * Removes a source, if held: O(threshold) in an array, O(1) in a Set (O(threshold) on the step
 * back to an array). A lone string is left alone: it is the only source, so the record still has
 * links only while more of that source's own links are being dropped, and the caller deletes the
 * record at the last one.
 */
function removeSource(record: TargetBacklinks, source: string): void {
  const s = record.sources;
  if (typeof s === 'string') return;
  if (Array.isArray(s)) {
    if (!s.includes(source)) return;
    const rest = s.filter((x) => x !== source);
    record.sources = rest.length === 1 ? (rest[0] as string) : rest;
  } else if (s.delete(source) && s.size <= SOURCE_SET_THRESHOLD) {
    record.sources = [...s];
  }
}

function maxOf(paths: ReadonlySet<string>): string {
  let max = '';
  for (const p of paths) if (p > max) max = p;
  return max;
}

/** Appends `path` to the list under `key`, creating the list on first use. */
function pushToList(map: Map<string, string[]>, key: string, path: string): void {
  const list = map.get(key);
  if (list) list.push(path);
  else map.set(key, [path]);
}

/** Removes `path` from the list under `key`, and the key once its list is empty. */
function removeFromList(map: Map<string, string[]>, key: string, path: string): void {
  const list = map.get(key);
  if (!list) return;
  const at = list.indexOf(path);
  if (at >= 0) list.splice(at, 1);
  if (list.length === 0) map.delete(key);
}

/** Headings and block ids as anchored links see them (text and id only). */
function sameAnchors(a: IndexEntry, b: IndexEntry): boolean {
  return (
    a.headings.length === b.headings.length &&
    a.blockIds.length === b.blockIds.length &&
    a.headings.every((h, i) => h.text === b.headings[i]?.text) &&
    a.blockIds.every((x, i) => x.id === b.blockIds[i]?.id)
  );
}

/** Tag names, and which of them come from frontmatter: what the tag structures are built from. */
function sameTags(a: IndexEntry, b: IndexEntry): boolean {
  if (a.tags.length !== b.tags.length) return false;
  const fa = new Set(frontmatterTags(a.frontmatter));
  const fb = new Set(frontmatterTags(b.frontmatter));
  return a.tags.every((t, i) => t === b.tags[i] && fa.has(t) === fb.has(t));
}

/** Records a path whose key another path already holds, so the other can be restored later. */
function trackCollision(
  members: Map<string, Set<string>>,
  key: string,
  byKey: ReadonlyMap<string, string>,
  path: string,
): void {
  const existing = byKey.get(key);
  if (existing === undefined) return;
  const set = members.get(key);
  if (set) set.add(path);
  else members.set(key, new Set([existing, path]));
}
