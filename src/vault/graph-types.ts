/**
 * The link graph's shared shapes: what resolving a link returns, and the small interface
 * `VaultGraph` (src/vault/graph.ts) calls to read and rebuild the link tables of either mode
 * (`ReferenceLinks` in graph-reference.ts, `IncrementalLinks` in graph-incremental.ts).
 *
 * Owns types only. It must never hold code or state: both modes import it, so anything with
 * behaviour here would be logic the reference path shares with the incremental one.
 */
import type { IndexEntry } from './frontmatter-index.ts';
import type { LinkRef } from './note-parse.ts';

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

export type Anchor = { heading?: string; block?: string };

/**
 * The link tables of one mode, as `VaultGraph` reads them. None of these methods checks
 * freshness: the graph decides when to rebuild (or, in incremental mode, update) before it
 * calls any of them.
 */
export interface LinkTables {
  /** Discards every table and builds them again from `entries` (`index.all()`, in its order)
   *  and the index's assets. */
  rebuild(entries: readonly IndexEntry[]): void;
  resolve(target: string, fromPath: string, anchor?: Anchor): Resolution;
  /** The note's resolved links, in link order; undefined for a path that is not a note. */
  outgoing(path: string): ResolvedLink[] | undefined;
  /** Ordered by source path (code units), then link position. */
  backlinks(path: string): Backlink[];
  /** Backlinks from *other* notes only (a self-link connects a note to nothing). */
  foreignBacklinkCount(path: string): number;
  /** Every note path in code-unit order (what `index.all()` yields). */
  entryPaths(): string[];
}
