/**
 * The tag tables behind `VaultGraph.tags()` and `notesWithTag()`: the exact tags each note
 * carries, every key those imply (a nested tag's ancestors included) and the rolled-up note sets
 * per key. Always rebuilt in full from the index's entries: on every full graph rebuild, and
 * lazily on the next read after `markStale()`. `VaultGraph.ensureFresh` calls it after an
 * incremental update whose `applyPending` reported a tag change (a note added or removed, or a
 * changed note's tags differ); the incremental tables never touch this module themselves.
 *
 * It must never read the link tables, never decide graph freshness (the caller brings the graph
 * up to date before reading), and never update in place: one rebuild path keeps both modes equal.
 */
import type { FrontmatterIndex, IndexEntry } from './frontmatter-index.ts';
import { norm } from './graph-lookup.ts';
import { frontmatterTags } from './note-parse.ts';
import { compareCaseInsensitive } from './tags.ts';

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

export class TagTables {
  private readonly index: FrontmatterIndex;
  private stale = false;
  /** Exact-tag contributions only, keyed by lowercase tag; never includes rolled-up children. */
  private directTagBuckets = new Map<string, TagBucket>();
  /** Every tag key that can be reported by tags()/notesWithTag(): direct tags plus every ancestor
   *  prefix a nested tag implies (so a parent with no literal occurrence of its own still shows up). */
  private tagKeyRegistry = new Map<string, TagKeyInfo>();
  /** notesForKey(includeNested=true) precomputed per registry key — O(T·depth) built once per
   *  rebuild instead of an O(T²) scan of every direct bucket on every tags() call. */
  private rolledTagBuckets = new Map<
    string,
    { frontmatterNotes: Set<string>; inlineNotes: Set<string> }
  >();

  constructor(index: FrontmatterIndex) {
    this.index = index;
  }

  /** The next read rebuilds the tables from the index. */
  markStale(): void {
    this.stale = true;
  }

  list(): TagInfo[] {
    this.ensure();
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
    includeNested: boolean,
  ): { path: string; sources: ('frontmatter' | 'inline')[] }[] {
    this.ensure();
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

  private ensure(): void {
    if (this.stale) this.rebuild();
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

  rebuild(entries: readonly IndexEntry[] = this.index.all()): void {
    this.stale = false;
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
}
