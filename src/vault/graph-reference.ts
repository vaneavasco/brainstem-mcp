/**
 * The reference link tables (`new VaultGraph(index, { incremental: false })`): every rebuild
 * resolves every note's links from scratch and builds the backlink lists from those results.
 * This is the oracle the incremental tables are compared with after random batches of changes
 * (tests/vault/graph-incremental.test.ts).
 *
 * It must never contain incremental code, nor call into graph-incremental.ts: a shared mistake
 * would make both modes agree and the oracle blind. What it shares with the incremental mode is
 * only the resolution rule (`NameTables.resolve`, graph-names.ts) and the shapes (graph-types.ts).
 */
import { baseName } from '../storage/path-policy.ts';
import type { FrontmatterIndex, IndexEntry } from './frontmatter-index.ts';
import { norm, stripMd } from './graph-lookup.ts';
import { NameTables } from './graph-names.ts';
import type { Anchor, Backlink, LinkTables, Resolution, ResolvedLink } from './graph-types.ts';
import type { LinkRef } from './note-parse.ts';

export class ReferenceLinks implements LinkTables {
  private readonly index: FrontmatterIndex;
  private readonly names: NameTables;
  private outgoingByPath = new Map<string, ResolvedLink[]>();
  /** The authoritative backlink lists, in source order then link order. */
  private backlinksByTarget = new Map<string, Backlink[]>();
  /** Note paths in code-unit order (index.all() order), so orphans()/hubs() don't re-copy. */
  private paths: string[] = [];

  constructor(index: FrontmatterIndex) {
    this.index = index;
    this.names = new NameTables(index);
  }

  rebuild(entries: readonly IndexEntry[]): void {
    this.paths = entries.map((e) => e.path);

    const names = this.names;
    names.reset();
    for (const entry of entries) {
      names.notesByPath.set(norm(stripMd(entry.path)), entry.path);
      const baseKey = norm(stripMd(baseName(entry.path)));
      const list = names.notesByBase.get(baseKey) ?? [];
      list.push(entry.path);
      names.notesByBase.set(baseKey, list);
    }
    for (const assetPath of this.index.assets()) {
      names.assetsByPath.set(norm(assetPath), assetPath);
      const baseKey = norm(baseName(assetPath));
      const list = names.assetsByBase.get(baseKey) ?? [];
      list.push(assetPath);
      names.assetsByBase.set(baseKey, list);
    }

    this.outgoingByPath = new Map();
    this.backlinksByTarget = new Map();
    for (const entry of entries) {
      const resolved = entry.links.map((link) => ({
        link,
        resolution: names.resolve(link.target, entry.path, {
          heading: link.heading,
          block: link.block,
        }),
      }));
      this.outgoingByPath.set(entry.path, resolved);
      for (const rl of resolved) {
        if (rl.resolution.status !== 'resolved') continue;
        const list = this.backlinksByTarget.get(rl.resolution.path) ?? [];
        list.push({ source: entry.path, link: rl.link });
        this.backlinksByTarget.set(rl.resolution.path, list);
      }
    }
  }

  resolve(target: string, fromPath: string, anchor?: Anchor): Resolution {
    return this.names.resolve(target, fromPath, anchor);
  }

  outgoing(path: string): ResolvedLink[] | undefined {
    return this.outgoingByPath.get(path);
  }

  linksOf(path: string): readonly LinkRef[] | undefined {
    return this.outgoingByPath.get(path)?.map((rl) => rl.link);
  }

  resolutionsOf(path: string): readonly Resolution[] | undefined {
    return this.outgoingByPath.get(path)?.map((rl) => rl.resolution);
  }

  backlinks(path: string): Backlink[] {
    return this.backlinksByTarget.get(path) ?? [];
  }

  backlinkCount(path: string): number {
    return this.backlinksByTarget.get(path)?.length ?? 0;
  }

  backlinkSources(path: string): string[] {
    const sources: string[] = [];
    for (const b of this.backlinksByTarget.get(path) ?? []) {
      if (sources.at(-1) !== b.source) sources.push(b.source);
    }
    return sources;
  }

  foreignBacklinkCount(path: string): number {
    let count = 0;
    for (const b of this.backlinksByTarget.get(path) ?? []) if (b.source !== path) count += 1;
    return count;
  }

  entryPaths(): string[] {
    return this.paths;
  }
}
