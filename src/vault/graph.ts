import { baseName, isMarkdownPath } from '../storage/path-policy.ts';
import type { FrontmatterIndex, IndexChange, IndexEntry } from './frontmatter-index.ts';
import {
  assetTokens,
  type LinkLookup,
  lookupOf,
  norm,
  noteTokens,
  stripMd,
  tokensOf,
} from './graph-lookup.ts';
import { frontmatterTags, type LinkRef } from './note-parse.ts';
import { compareCaseInsensitive } from './tags.ts';

export type Resolution =
  | { status: 'resolved'; path: string; anchorFound?: boolean }
  | { status: 'ambiguous'; candidates: string[] }
  | { status: 'unresolved' };

export interface ResolvedLink {
  link: LinkRef;
  resolution: Resolution;
}

export interface Backlink {
  source: string;
  link: LinkRef;
}

/** More changed paths than this between two queries: the graph rebuilds instead of updating. */
export const MAX_INCREMENTAL_CHANGES = 2_000;

/** The intern table is rebuilt from the dependency records once it holds more than this many
 *  times its size at the last rebuild (and more than `INTERN_FLOOR`). */
export const INTERN_SLACK = 2;
export const INTERN_FLOOR = 10_000;

export interface GraphStats {
  /** Full rebuilds so far. */
  rebuilds: number;
  /** Incremental updates so far. */
  updates: number;
}

export interface TagInfo {
  tag: string;
  count: number;
  nested: boolean;
  frontmatter: number;
  inline: number;
}

/** Notes contributing a single, exact (leaf) tag string — never rolled up into a parent. */
interface TagBucket {
  display: string;
  frontmatterNotes: Set<string>;
  inlineNotes: Set<string>;
}

interface TagKeyInfo {
  display: string;
  nested: boolean;
}

type Anchor = { heading?: string; block?: string };

/**
 * Derives the vault's link/backlink/tag graph from a `FrontmatterIndex`. Every public method calls
 * `ensureFresh()`, which brings the derived maps up to date only when `index.version` has changed
 * since the last build — cheap to call repeatedly, and always consistent with the live index.
 *
 * By default it subscribes to the index and applies only the paths that changed (see
 * `applyPending`); a full rebuild happens the first time, after more than `MAX_INCREMENTAL_CHANGES`
 * changed paths, when a notification was missed, and on `refresh()`. With `incremental: false` it
 * rebuilds in full on every version change and keeps none of the incremental bookkeeping: that
 * path is the reference the oracle test compares the incremental one against.
 */
export class VaultGraph {
  private readonly index: FrontmatterIndex;
  private readonly incremental: boolean;
  private builtVersion = -1;
  private rebuilds = 0;
  private updates = 0;

  // Incremental bookkeeping (unused when `incremental` is false).
  private pendingNotes = new Set<string>();
  private pendingAssets = new Set<string>();
  private notifications = 0;
  private overflow = false;
  /** The entry the graph last processed per note: entries are immutable, so this is also what
   *  the headings, block ids and tags were when the graph last looked. */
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
  /** target -> source -> that source's links resolving to the target, in link order. */
  private backlinksBySource = new Map<string, Map<string, Backlink[]>>();
  /** Keys with more than one path (paths differing only in letter case): all the members. */
  private noteKeyMembers = new Map<string, Set<string>>();
  private assetKeyMembers = new Map<string, Set<string>>();
  private tagsStale = false;
  private entryPathsStale = false;

  private notesByPath = new Map<string, string>();
  private notesByBase = new Map<string, string[]>();
  private assetsByPath = new Map<string, string>();
  private assetsByBase = new Map<string, string[]>();
  private outgoingByPath = new Map<string, ResolvedLink[]>();
  /** Non-incremental: the authoritative backlink lists, built by each full rebuild. Incremental:
   *  only a lazily filled cache of the ordered list per target, built from `backlinksBySource` on
   *  first read and deleted whenever a source's contributions to that target change (or on a
   *  full rebuild, which starts it empty). */
  private backlinksByPath = new Map<string, Backlink[]>();
  /** Exact-tag contributions only, keyed by lowercase tag; never includes rolled-up children. */
  private directTagBuckets = new Map<string, TagBucket>();
  /** Every tag key that can be reported by tags()/notesWithTag(): direct tags plus every ancestor
   *  prefix a nested tag implies (so a parent with no literal occurrence of its own still shows up). */
  private tagKeyRegistry = new Map<string, TagKeyInfo>();
  /** Entry paths in code-unit order (index.all() order), so orphans()/hubs() don't re-copy.
   *  Set by each full rebuild; in incremental mode recomputed lazily (`sortedEntryPaths`) once a
   *  note was added or removed (`entryPathsStale`). */
  private entryPaths: string[] = [];
  /** notesForKey(includeNested=true) precomputed per registry key — O(T·depth) built once per
   *  rebuild instead of an O(T²) scan of every direct bucket on every tags() call. */
  private rolledTagBuckets = new Map<
    string,
    { frontmatterNotes: Set<string>; inlineNotes: Set<string> }
  >();

  constructor(index: FrontmatterIndex, options: { incremental?: boolean } = {}) {
    this.index = index;
    this.incremental = options.incremental ?? true;
    // The subscription lives as long as the index does; one graph lives as long as its index.
    if (this.incremental) index.subscribe((change) => this.onChange(change));
  }

  /** Discards the derived state and rebuilds it from the index now. */
  refresh(): void {
    this.fullRebuild();
  }

  stats(): GraphStats {
    return { rebuilds: this.rebuilds, updates: this.updates };
  }

  resolve(target: string, fromPath: string, anchor?: Anchor): Resolution {
    this.ensureFresh();
    return this.resolveCore(target, fromPath, anchor);
  }

  outgoing(path: string): ResolvedLink[] {
    this.ensureFresh();
    return this.outgoingByPath.get(path) ?? [];
  }

  backlinks(path: string): Backlink[] {
    this.ensureFresh();
    return this.backlinkList(path);
  }

  embedsOf(path: string): Backlink[] {
    this.ensureFresh();
    return this.backlinkList(path).filter((b) => b.link.embed);
  }

  /** Ordered by source path (code units), then link position. */
  private backlinkList(path: string): Backlink[] {
    const cached = this.backlinksByPath.get(path);
    if (cached || !this.incremental) return cached ?? [];
    const bySource = this.backlinksBySource.get(path);
    if (!bySource) return [];
    const list: Backlink[] = [];
    for (const source of [...bySource.keys()].sort()) {
      for (const b of bySource.get(source) ?? []) list.push(b);
    }
    this.backlinksByPath.set(path, list);
    return list;
  }

  tags(): TagInfo[] {
    this.ensureFresh();
    this.ensureTags();
    return [...this.tagKeyRegistry.entries()]
      .map(([key, info]) => {
        const { frontmatterNotes, inlineNotes } = this.notesForKey(key, true);
        return {
          tag: info.display,
          count: new Set([...frontmatterNotes, ...inlineNotes]).size,
          nested: info.nested,
          frontmatter: frontmatterNotes.size,
          inline: inlineNotes.size,
        };
      })
      .sort((a, b) => b.count - a.count || compareCaseInsensitive(a.tag, b.tag));
  }

  notesWithTag(
    tag: string,
    includeNested = true,
  ): { path: string; sources: ('frontmatter' | 'inline')[] }[] {
    this.ensureFresh();
    this.ensureTags();
    const key = norm(tag);
    const { frontmatterNotes, inlineNotes } = this.notesForKey(key, includeNested);
    const perNote = new Map<string, Set<'frontmatter' | 'inline'>>();
    for (const p of frontmatterNotes) {
      if (!perNote.has(p)) perNote.set(p, new Set());
      perNote.get(p)?.add('frontmatter');
    }
    for (const p of inlineNotes) {
      if (!perNote.has(p)) perNote.set(p, new Set());
      perNote.get(p)?.add('inline');
    }
    return [...perNote.entries()]
      .map(([path, sources]) => ({ path, sources: [...sources].sort() }))
      .sort((a, b) => compareCaseInsensitive(a.path, b.path));
  }

  /** Notes contributing to `key`: the precomputed rollup (with every descendant) or the direct
   *  bucket alone. Returns internal sets — callers only read, never mutate. */
  private notesForKey(
    key: string,
    includeNested: boolean,
  ): { frontmatterNotes: ReadonlySet<string>; inlineNotes: ReadonlySet<string> } {
    const bucket = includeNested ? this.rolledTagBuckets.get(key) : this.directTagBuckets.get(key);
    return bucket ?? { frontmatterNotes: new Set(), inlineNotes: new Set() };
  }

  /**
   * Notes with neither a resolved outgoing link nor a backlink. A link that resolves to its own
   * source — `[[#Heading]]`/`[[^block]]` (target ''), or a by-name link to the note itself —
   * connects the note to nothing, so it counts as neither: it must not rescue a note from
   * orphanhood, nor inflate its rank in `hubs()`.
   */
  orphans(exclude?: (path: string) => boolean): string[] {
    this.ensureFresh();
    const result: string[] = [];
    for (const path of this.sortedEntryPaths()) {
      if (!isMarkdownPath(path)) continue;
      const hasResolvedOut = (this.outgoingByPath.get(path) ?? []).some(
        (rl) => rl.resolution.status === 'resolved' && rl.resolution.path !== path,
      );
      const hasBacklinks = this.foreignBacklinkCount(path) > 0;
      if (hasResolvedOut || hasBacklinks) continue;
      if (exclude?.(path)) continue;
      result.push(path);
    }
    return result.sort(compareCaseInsensitive);
  }

  /** Backlinks from *other* notes only — see `orphans()` for why self-links do not count. */
  private foreignBacklinkCount(path: string): number {
    let count = 0;
    if (this.incremental) {
      for (const [source, links] of this.backlinksBySource.get(path) ?? []) {
        if (source !== path) count += links.length;
      }
      return count;
    }
    for (const b of this.backlinksByPath.get(path) ?? []) if (b.source !== path) count += 1;
    return count;
  }

  /** Most-linked-to notes first. Self-links are excluded, exactly as in `orphans()`. */
  hubs(limit?: number): { path: string; backlinks: number }[] {
    this.ensureFresh();
    const all = this.sortedEntryPaths()
      .map((path) => ({ path, backlinks: this.foreignBacklinkCount(path) }))
      .filter((h) => h.backlinks > 0)
      .sort((a, b) => b.backlinks - a.backlinks || compareCaseInsensitive(a.path, b.path));
    return typeof limit === 'number' ? all.slice(0, limit) : all;
  }

  unresolved(): { source: string; link: LinkRef }[] {
    this.ensureFresh();
    const result: { source: string; link: LinkRef }[] = [];
    for (const source of this.sortedEntryPaths()) {
      for (const rl of this.outgoingByPath.get(source) ?? []) {
        if (rl.resolution.status === 'unresolved') result.push({ source, link: rl.link });
      }
    }
    return result;
  }

  ambiguous(): { source: string; link: LinkRef; candidates: string[] }[] {
    this.ensureFresh();
    const result: { source: string; link: LinkRef; candidates: string[] }[] = [];
    for (const source of this.sortedEntryPaths()) {
      for (const rl of this.outgoingByPath.get(source) ?? []) {
        if (rl.resolution.status === 'ambiguous') {
          result.push({ source, link: rl.link, candidates: rl.resolution.candidates });
        }
      }
    }
    return result;
  }

  private ensureFresh(): void {
    if (this.builtVersion === this.index.version) return;
    if (
      !this.incremental ||
      this.builtVersion < 0 ||
      this.overflow ||
      this.index.version - this.builtVersion !== this.notifications
    ) {
      this.fullRebuild();
      return;
    }
    this.applyPending();
    this.builtVersion = this.index.version;
    this.pendingNotes.clear();
    this.pendingAssets.clear();
    this.notifications = 0;
    this.updates += 1;
  }

  private fullRebuild(): void {
    this.rebuild();
    this.builtVersion = this.index.version;
    this.rebuilds += 1;
    this.pendingNotes.clear();
    this.pendingAssets.clear();
    this.notifications = 0;
    this.overflow = false;
  }

  private onChange(change: IndexChange): void {
    this.notifications += 1;
    if (this.overflow || this.builtVersion < 0) return;
    for (const p of change.notes) this.pendingNotes.add(p);
    for (const p of change.assets) this.pendingAssets.add(p);
    if (this.pendingNotes.size + this.pendingAssets.size > MAX_INCREMENTAL_CHANGES) {
      this.overflow = true;
      this.pendingNotes.clear();
      this.pendingAssets.clear();
    }
  }

  private rebuild(): void {
    const entries = this.index.all();
    this.entryPaths = entries.map((e) => e.path);
    this.entryPathsStale = false;
    this.tagsStale = false;
    if (this.incremental) {
      this.seen = new Map(entries.map((e) => [e.path, e]));
      this.knownAssets = new Set(this.index.assets());
      this.deps = new Map();
      this.interned = new Map();
      this.backlinksBySource = new Map();
      this.noteKeyMembers = new Map();
      this.assetKeyMembers = new Map();
    }

    this.notesByPath = new Map();
    this.notesByBase = new Map();
    for (const entry of entries) {
      const pathKey = norm(stripMd(entry.path));
      if (this.incremental)
        trackCollision(this.noteKeyMembers, pathKey, this.notesByPath, entry.path);
      this.notesByPath.set(pathKey, entry.path);
      const baseKey = norm(stripMd(baseName(entry.path)));
      const list = this.notesByBase.get(baseKey) ?? [];
      list.push(entry.path);
      this.notesByBase.set(baseKey, list);
    }

    this.assetsByPath = new Map();
    this.assetsByBase = new Map();
    for (const assetPath of this.index.assets()) {
      const pathKey = norm(assetPath);
      if (this.incremental)
        trackCollision(this.assetKeyMembers, pathKey, this.assetsByPath, assetPath);
      this.assetsByPath.set(pathKey, assetPath);
      const baseKey = norm(baseName(assetPath));
      const list = this.assetsByBase.get(baseKey) ?? [];
      list.push(assetPath);
      this.assetsByBase.set(baseKey, list);
    }

    this.outgoingByPath = new Map();
    this.backlinksByPath = new Map();
    for (const entry of entries) {
      if (this.incremental) {
        this.resolveSource(entry);
        continue;
      }
      const resolved = entry.links.map((link) => ({
        link,
        resolution: this.resolveCore(link.target, entry.path, {
          heading: link.heading,
          block: link.block,
        }),
      }));
      this.outgoingByPath.set(entry.path, resolved);
      for (const rl of resolved) {
        if (rl.resolution.status !== 'resolved') continue;
        const list = this.backlinksByPath.get(rl.resolution.path) ?? [];
        list.push({ source: entry.path, link: rl.link });
        this.backlinksByPath.set(rl.resolution.path, list);
      }
    }

    this.internBaseline = this.interned.size;
    this.rebuildTags(entries);
  }

  /**
   * Incremental mode: resolves one note's links against the current maps, stores them with the
   * note's lookup-token record and adds its contributions to the targets' backlinks.
   */
  private resolveSource(entry: IndexEntry): void {
    const tokens = new Set<string>();
    const resolved: ResolvedLink[] = [];
    for (const link of entry.links) {
      const lk = lookupOf(link.target);
      for (const t of tokensOf(lk)) tokens.add(this.intern(t));
      resolved.push({
        link,
        resolution: this.resolveCore(
          link.target,
          entry.path,
          {
            heading: link.heading,
            block: link.block,
          },
          lk,
        ),
      });
    }
    this.outgoingByPath.set(entry.path, resolved);
    this.deps.set(entry.path, [...tokens]);
    for (const rl of resolved) {
      if (rl.resolution.status !== 'resolved') continue;
      const target = rl.resolution.path;
      let bySource = this.backlinksBySource.get(target);
      if (!bySource) {
        bySource = new Map();
        this.backlinksBySource.set(target, bySource);
      }
      const list = bySource.get(entry.path);
      const backlink = { source: entry.path, link: rl.link };
      if (list) list.push(backlink);
      else bySource.set(entry.path, [backlink]);
      this.backlinksByPath.delete(target);
    }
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

  /** Incremental mode: removes one source's contributions to its targets' backlinks. */
  private dropContributions(source: string): void {
    for (const rl of this.outgoingByPath.get(source) ?? []) {
      if (rl.resolution.status !== 'resolved') continue;
      const target = rl.resolution.path;
      const bySource = this.backlinksBySource.get(target);
      if (!bySource) continue;
      bySource.delete(source);
      if (bySource.size === 0) this.backlinksBySource.delete(target);
      this.backlinksByPath.delete(target);
    }
  }

  /** entry paths in code-unit order (what `index.all()` yields). */
  private sortedEntryPaths(): string[] {
    if (this.entryPathsStale) {
      this.entryPaths = [...this.outgoingByPath.keys()].sort();
      this.entryPathsStale = false;
    }
    return this.entryPaths;
  }

  private ensureTags(): void {
    if (this.tagsStale) this.rebuildTags();
  }

  /** Applies the paths that changed since the last build; the result equals a full rebuild. */
  private applyPending(): void {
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
        for (const [source, links] of this.backlinksBySource.get(path) ?? []) {
          if (links.some((b) => b.link.heading || b.link.block)) dirty.add(source);
        }
      }
      if (!sameTags(was, now)) this.tagsStale = true;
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
      this.tagsStale = true;
      this.entryPathsStale = true;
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
  }

  private addNoteName(path: string): void {
    const key = norm(stripMd(path));
    const existing = this.notesByPath.get(key);
    const members = this.noteKeyMembers.get(key);
    if (members) {
      members.add(path);
      this.notesByPath.set(key, maxOf(members));
    } else if (existing !== undefined && existing !== path) {
      const pair = new Set([existing, path]);
      this.noteKeyMembers.set(key, pair);
      this.notesByPath.set(key, maxOf(pair));
    } else {
      this.notesByPath.set(key, path);
    }
    const baseKey = norm(stripMd(baseName(path)));
    const list = this.notesByBase.get(baseKey);
    if (list) list.push(path);
    else this.notesByBase.set(baseKey, [path]);
  }

  private removeNoteName(path: string): void {
    const key = norm(stripMd(path));
    const members = this.noteKeyMembers.get(key);
    if (members) {
      members.delete(path);
      if (members.size <= 1) this.noteKeyMembers.delete(key);
      const [only] = members;
      if (only !== undefined) this.notesByPath.set(key, members.size === 1 ? only : maxOf(members));
    } else if (this.notesByPath.get(key) === path) {
      this.notesByPath.delete(key);
    }
    const baseKey = norm(stripMd(baseName(path)));
    const list = this.notesByBase.get(baseKey);
    if (!list) return;
    const at = list.indexOf(path);
    if (at >= 0) list.splice(at, 1);
    if (list.length === 0) this.notesByBase.delete(baseKey);
  }

  private addAssetName(path: string, touched: Set<string>): void {
    const key = norm(path);
    touched.add(key);
    const existing = this.assetsByPath.get(key);
    const members = this.assetKeyMembers.get(key);
    if (members) members.add(path);
    else if (existing !== undefined && existing !== path) {
      this.assetKeyMembers.set(key, new Set([existing, path]));
    } else this.assetsByPath.set(key, path);
    const baseKey = norm(baseName(path));
    const list = this.assetsByBase.get(baseKey);
    if (list) list.push(path);
    else this.assetsByBase.set(baseKey, [path]);
  }

  private removeAssetName(path: string, touched: Set<string>): void {
    const key = norm(path);
    touched.add(key);
    const members = this.assetKeyMembers.get(key);
    if (members) members.delete(path);
    else if (this.assetsByPath.get(key) === path) this.assetsByPath.delete(key);
    const baseKey = norm(baseName(path));
    const list = this.assetsByBase.get(baseKey);
    if (!list) return;
    const at = list.indexOf(path);
    if (at >= 0) list.splice(at, 1);
    if (list.length === 0) this.assetsByBase.delete(baseKey);
  }

  /** A full rebuild keeps, per key, the asset last in the index's own (insertion) order. */
  private settleAssetKeys(keys: Set<string>): void {
    for (const key of keys) {
      const members = this.assetKeyMembers.get(key);
      if (!members) continue;
      if (members.size <= 1) {
        this.assetKeyMembers.delete(key);
        const [only] = members;
        if (only !== undefined) this.assetsByPath.set(key, only);
        else this.assetsByPath.delete(key);
        continue;
      }
      let last: string | undefined;
      for (const a of this.index.assets()) if (members.has(a)) last = a;
      if (last !== undefined) this.assetsByPath.set(key, last);
    }
  }

  private rebuildTags(entries: IndexEntry[] = this.index.all()): void {
    this.tagsStale = false;
    this.directTagBuckets = new Map();
    for (const entry of entries) {
      const fmTags = new Set(frontmatterTags(entry.frontmatter));
      for (const tag of entry.tags) {
        const key = norm(tag);
        const source: 'frontmatter' | 'inline' = fmTags.has(tag) ? 'frontmatter' : 'inline';
        let bucket = this.directTagBuckets.get(key);
        if (!bucket) {
          bucket = { display: tag, frontmatterNotes: new Set(), inlineNotes: new Set() };
          this.directTagBuckets.set(key, bucket);
        }
        if (source === 'frontmatter') bucket.frontmatterNotes.add(entry.path);
        else bucket.inlineNotes.add(entry.path);
      }
    }

    // Every direct tag key plus its ancestor prefixes (e.g. 'a/b/c' also registers 'a' and 'a/b'),
    // so a parent with no literal occurrence of its own still appears in tags(). Display casing is
    // the first spelling seen, in the same entries/tags iteration order as directTagBuckets above.
    this.tagKeyRegistry = new Map();
    for (const bucket of this.directTagBuckets.values()) {
      const segments = bucket.display.split('/');
      for (let i = 1; i <= segments.length; i += 1) {
        const display = segments.slice(0, i).join('/');
        const key = norm(display);
        if (!this.tagKeyRegistry.has(key)) this.tagKeyRegistry.set(key, { display, nested: i > 1 });
      }
    }

    // Roll every direct bucket up into each of its ancestor prefixes once, at rebuild time, so
    // tags()/notesWithTag() are O(keys) lookups instead of re-scanning every direct bucket per
    // call (which made tags() O(T²) in the number of tag keys).
    this.rolledTagBuckets = new Map();
    for (const key of this.tagKeyRegistry.keys()) {
      this.rolledTagBuckets.set(key, { frontmatterNotes: new Set(), inlineNotes: new Set() });
    }
    for (const [dkey, bucket] of this.directTagBuckets) {
      const segments = dkey.split('/');
      for (let i = 1; i <= segments.length; i += 1) {
        const rolled = this.rolledTagBuckets.get(segments.slice(0, i).join('/'));
        if (!rolled) continue;
        for (const p of bucket.frontmatterNotes) rolled.frontmatterNotes.add(p);
        for (const p of bucket.inlineNotes) rolled.inlineNotes.add(p);
      }
    }
  }

  /** Resolution logic against the already-fresh lookup maps; never triggers a rebuild itself. */
  private resolveCore(
    target: string,
    fromPath: string,
    anchor?: Anchor,
    lk: LinkLookup = lookupOf(target),
  ): Resolution {
    if (lk.self) return this.withAnchor(fromPath, anchor);

    let candidates: string[];
    if (lk.byPath) {
      const notePath = this.notesByPath.get(lk.noteKey);
      if (notePath) {
        candidates = [notePath];
      } else {
        const assetPath = lk.assetKey === null ? undefined : this.assetsByPath.get(lk.assetKey);
        candidates = assetPath ? [assetPath] : [];
      }
    } else {
      const noteMatches = this.notesByBase.get(lk.noteKey) ?? [];
      const assetMatches = lk.assetKey === null ? [] : (this.assetsByBase.get(lk.assetKey) ?? []);
      candidates = [...noteMatches, ...assetMatches];
    }
    const [first, ...rest] = [...new Set(candidates)].sort();
    if (!first) return { status: 'unresolved' };
    if (rest.length > 0) return { status: 'ambiguous', candidates: [first, ...rest] };
    return this.withAnchor(first, anchor);
  }

  private withAnchor(
    path: string,
    anchor?: Anchor,
  ): { status: 'resolved'; path: string; anchorFound?: boolean } {
    if (!anchor || (!anchor.heading && !anchor.block)) return { status: 'resolved', path };
    const entry = this.index.get(path);
    if (!entry) return { status: 'resolved', path };
    let found: boolean;
    if (anchor.heading) {
      const want = (anchor.heading.split('#').at(-1) ?? '').toLowerCase();
      found = entry.headings.some((h) => h.text.toLowerCase() === want);
    } else {
      const want = (anchor.block ?? '').toLowerCase();
      found = entry.blockIds.some((b) => b.id.toLowerCase() === want);
    }
    return { status: 'resolved', path, anchorFound: found };
  }
}

function maxOf(paths: ReadonlySet<string>): string {
  let max = '';
  for (const p of paths) if (p > max) max = p;
  return max;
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
