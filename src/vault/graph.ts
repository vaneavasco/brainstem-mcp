/**
 * `VaultGraph`: the vault's link/backlink/tag graph, derived from a `FrontmatterIndex`. This file
 * owns the public queries, the freshness decision (`ensureFresh`: nothing, an incremental update
 * or a full rebuild) and the counters `stats()` reports; the tables themselves live in their own
 * modules (ADR 0010, "Code layout"):
 *
 * - graph-types.ts — the shared shapes and the `LinkTables` interface this class calls;
 * - graph-lookup.ts — what resolving a link target reads, and the tokens that depend on it;
 * - graph-names.ts — the name tables and the resolution rule both modes use;
 * - graph-reference.ts — the reference tables (`incremental: false`), rebuilt in full each time;
 * - graph-incremental.ts — the incremental tables and all their bookkeeping;
 * - graph-tags.ts — the tag tables.
 *
 * It must never build or patch a table itself, and never let the reference mode reach any
 * incremental code: the reference is the oracle the incremental mode is tested against.
 */
import { isMarkdownPath } from '../storage/path-policy.ts';
import type { FrontmatterIndex } from './frontmatter-index.ts';
import { IncrementalLinks } from './graph-incremental.ts';
import { ReferenceLinks } from './graph-reference.ts';
import { type TagInfo, TagTables } from './graph-tags.ts';
import type { Anchor, Backlink, LinkTables, Resolution, ResolvedLink } from './graph-types.ts';
import type { LinkRef } from './note-parse.ts';
import { compareCaseInsensitive } from './tags.ts';

export { INTERN_FLOOR, INTERN_SLACK, MAX_INCREMENTAL_CHANGES } from './graph-incremental.ts';
export type { TagInfo } from './graph-tags.ts';
export type { Backlink, Resolution, ResolvedLink } from './graph-types.ts';

export interface GraphStats {
  /** Full rebuilds so far. */
  rebuilds: number;
  /** Incremental updates so far. */
  updates: number;
}

/**
 * Every public method calls `ensureFresh()`, which brings the derived tables up to date only when
 * `index.version` has changed since the last build — cheap to call repeatedly, and always
 * consistent with the live index.
 *
 * By default the incremental tables subscribe to the index and apply only the paths that changed;
 * a full rebuild happens the first time, after more than `MAX_INCREMENTAL_CHANGES` changed paths,
 * when a notification was missed, and on `refresh()`. With `incremental: false` the reference
 * tables rebuild in full on every version change and keep none of the incremental bookkeeping:
 * that path is the reference the oracle test compares the incremental one against.
 */
export class VaultGraph {
  private readonly index: FrontmatterIndex;
  private readonly links: LinkTables;
  /** The same object as `links` in incremental mode; null in reference mode. */
  private readonly incremental: IncrementalLinks | null;
  private readonly tagTables: TagTables;
  private builtVersion = -1;
  private rebuilds = 0;
  private updates = 0;

  constructor(index: FrontmatterIndex, options: { incremental?: boolean } = {}) {
    this.index = index;
    this.incremental = (options.incremental ?? true) ? new IncrementalLinks(index) : null;
    this.links = this.incremental ?? new ReferenceLinks(index);
    this.tagTables = new TagTables(index);
  }

  /** Discards the derived state and rebuilds it from the index now. */
  refresh(): void {
    this.fullRebuild();
  }

  stats(): GraphStats {
    return { rebuilds: this.rebuilds, updates: this.updates };
  }

  /** Brings the tables up to date with the index now, and does nothing else: the next query
   *  then pays neither a rebuild nor an update. */
  warm(): void {
    this.ensureFresh();
  }

  resolve(target: string, fromPath: string, anchor?: Anchor): Resolution {
    this.ensureFresh();
    return this.links.resolve(target, fromPath, anchor);
  }

  outgoing(path: string): ResolvedLink[] {
    this.ensureFresh();
    return this.links.outgoing(path) ?? [];
  }

  /** What each of the note's links resolved to, in link order: `outgoing(path)`'s resolutions
   *  without building its records; empty for a path that is not a note. */
  resolutionsOf(path: string): readonly Resolution[] {
    this.ensureFresh();
    return this.links.resolutionsOf(path) ?? [];
  }

  /** Ordered by source path (code units), then link position. */
  backlinks(path: string): Backlink[] {
    this.ensureFresh();
    return this.links.backlinks(path);
  }

  /** `backlinks(path).length`, without listing them. */
  backlinkCount(path: string): number {
    this.ensureFresh();
    return this.links.backlinkCount(path);
  }

  /** The distinct notes linking to `path`, in the order `backlinks` lists them (code units). */
  backlinkSources(path: string): string[] {
    this.ensureFresh();
    return this.links.backlinkSources(path);
  }

  embedsOf(path: string): Backlink[] {
    this.ensureFresh();
    return this.links.backlinks(path).filter((b) => b.link.embed);
  }

  tags(): TagInfo[] {
    this.ensureFresh();
    return this.tagTables.list();
  }

  notesWithTag(
    tag: string,
    includeNested = true,
  ): { path: string; sources: ('frontmatter' | 'inline')[] }[] {
    this.ensureFresh();
    return this.tagTables.notesWithTag(tag, includeNested);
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
    for (const path of this.links.entryPaths()) {
      if (!isMarkdownPath(path)) continue;
      const hasResolvedOut = (this.links.resolutionsOf(path) ?? []).some(
        (r) => r.status === 'resolved' && r.path !== path,
      );
      const hasBacklinks = this.links.foreignBacklinkCount(path) > 0;
      if (hasResolvedOut || hasBacklinks) continue;
      if (exclude?.(path)) continue;
      result.push(path);
    }
    return result.sort(compareCaseInsensitive);
  }

  /** Most-linked-to notes first. Self-links are excluded, exactly as in `orphans()`. */
  hubs(limit?: number): { path: string; backlinks: number }[] {
    this.ensureFresh();
    const all = this.links
      .entryPaths()
      .map((path) => ({ path, backlinks: this.links.foreignBacklinkCount(path) }))
      .filter((h) => h.backlinks > 0)
      .sort((a, b) => b.backlinks - a.backlinks || compareCaseInsensitive(a.path, b.path));
    return typeof limit === 'number' ? all.slice(0, limit) : all;
  }

  unresolved(): { source: string; link: LinkRef }[] {
    this.ensureFresh();
    const result: { source: string; link: LinkRef }[] = [];
    for (const source of this.links.entryPaths()) {
      const resolutions = this.links.resolutionsOf(source) ?? [];
      const links = this.links.linksOf(source) ?? [];
      for (let i = 0; i < resolutions.length; i += 1) {
        if (resolutions[i]?.status !== 'unresolved') continue;
        result.push({ source, link: links[i] as LinkRef });
      }
    }
    return result;
  }

  ambiguous(): { source: string; link: LinkRef; candidates: string[] }[] {
    this.ensureFresh();
    const result: { source: string; link: LinkRef; candidates: string[] }[] = [];
    for (const source of this.links.entryPaths()) {
      const resolutions = this.links.resolutionsOf(source) ?? [];
      const links = this.links.linksOf(source) ?? [];
      for (let i = 0; i < resolutions.length; i += 1) {
        const r = resolutions[i];
        if (r?.status !== 'ambiguous') continue;
        result.push({ source, link: links[i] as LinkRef, candidates: r.candidates });
      }
    }
    return result;
  }

  /**
   * Nothing when the tables match `index.version`. Otherwise a full rebuild in reference mode,
   * before the first build, after more than `MAX_INCREMENTAL_CHANGES` changed paths (overflow),
   * or when the notifications received differ from the version distance (one was missed); an
   * incremental update in every other case.
   *
   * Invariant, split across two classes: `builtVersion` (here) and the incremental tables'
   * pending paths, notification count and overflow flag describe the same moment, so they are
   * reset together and only in two places: `fullRebuild` (`links.rebuild` resets the incremental
   * side, then `builtVersion` is set) and the update branch below (`applyPending` clears the
   * pending paths and the count, the overflow flag being false there, then `builtVersion` is
   * set). `IncrementalLinks.built` is that unit's own copy of
   * `builtVersion >= 0`, set by the same `rebuild`. Setting `builtVersion` anywhere else, or
   * rebuilding or updating the link tables without setting it, puts the two out of step: the
   * version-distance check would then skip a rebuild it needs or force one it does not.
   */
  private ensureFresh(): void {
    const version = this.index.version;
    if (this.builtVersion === version) return;
    const inc = this.incremental;
    if (
      inc === null ||
      this.builtVersion < 0 ||
      inc.overflowed ||
      version - this.builtVersion !== inc.notificationCount
    ) {
      this.fullRebuild();
      return;
    }
    if (inc.applyPending()) this.tagTables.markStale();
    this.builtVersion = version;
    this.updates += 1;
  }

  private fullRebuild(): void {
    const entries = this.index.all();
    this.links.rebuild(entries);
    this.tagTables.rebuild(entries);
    this.builtVersion = this.index.version;
    this.rebuilds += 1;
  }
}
