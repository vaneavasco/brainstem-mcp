/**
 * The name tables a link resolves against (note and asset paths by full-path key and by
 * base-name key) and the resolution rule itself. Each mode (graph-reference.ts,
 * graph-incremental.ts) owns one instance and fills it its own way; both resolve through
 * `resolve` here and turn a target into its lookup with `lookupOf` (graph-lookup.ts), which is
 * what makes "a link depends on exactly what resolving it reads" true.
 *
 * It must never change a table while resolving, never trigger a rebuild, and never hold any
 * incremental bookkeeping: it is the part both modes share, so the reference path stays an
 * independent oracle for the incremental one.
 *
 * The four maps are public fields, and both builders (`ReferenceLinks.rebuild`, and
 * `IncrementalLinks` in its full build and its add/remove helpers) fill them directly: those
 * loops run once per note and per asset, and going through a method per insertion would only
 * add a call on that path. So "never change a table while resolving" is held by convention,
 * not by the types: only `reset()` and the owning mode's builders write the maps; `resolve` only
 * reads them.
 */
import type { FrontmatterIndex } from './frontmatter-index.ts';
import { type LinkLookup, lookupOf } from './graph-lookup.ts';
import type { Anchor, Resolution } from './graph-types.ts';

export class NameTables {
  private readonly index: FrontmatterIndex;
  notesByPath = new Map<string, string>();
  notesByBase = new Map<string, string[]>();
  assetsByPath = new Map<string, string>();
  assetsByBase = new Map<string, string[]>();

  constructor(index: FrontmatterIndex) {
    this.index = index;
  }

  /** Empties every table (fresh maps, as a full rebuild starts from). */
  reset(): void {
    this.notesByPath = new Map();
    this.notesByBase = new Map();
    this.assetsByPath = new Map();
    this.assetsByBase = new Map();
  }

  /** Resolution logic against the current tables; never triggers a rebuild itself. */
  resolve(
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
