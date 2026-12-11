import { baseName, isMarkdownPath } from '../storage/path-policy.ts';
import { failedEntryMessage, VaultError } from '../storage/types.ts';
import { parseCanvas, rewriteFileNodes, serializeCanvas } from '../vault/canvas.ts';
import { norm, stripMd } from '../vault/graph-lookup.ts';
import {
  newTargetText,
  OverlappingLinksError,
  rewriteLinks,
  type TargetRewrite,
} from '../vault/link-rewrite.ts';
import type { LinkRef } from '../vault/note-parse.ts';
// Type-only on purpose: a value import would re-arm the register.ts import cycle (register →
// manage → move → register) that C3 in the Phase 4 final review defused via args.ts.
import type { ToolContext } from './register.ts';

export interface MovedPath {
  oldPath: string;
  newPath: string;
  kind: 'note' | 'asset';
}

/** The rewrites planned for one source note, and the version of it they were computed from. */
export interface SourceRewrites {
  /** Hash of the index entry whose `links` the rewrites' offsets belong to: only text with this
   *  hash is ever spliced, and the write carries it as `expectedHash`. A move keeps a file's
   *  content, so this also names a source that moved with a folder, at its new path. */
  hash: string;
  rewrites: { link: LinkRef; newPath: string }[];
}

/** What vault_move derives from the index and the graph: before the lock, to choose the lock
 *  set (`planMove`); under the lock, to apply (`replanInLock`). */
export interface MovePlan {
  src: string;
  dst: string;
  /** The `updateLinks` argument as given (the default depends on what `src` is). */
  updateLinks: boolean | undefined;
  /** True when src is a single indexed note or asset (not a folder). */
  singleFile: boolean;
  moved: MovedPath[];
  rewritesBySource: Map<string, SourceRewrites>;
  /** Sources known at plan time not to be rewritten (see `replanInLock`), already worded. */
  failed: { path: string; error: string }[];
  /** Paths the first plan moved that the index no longer held under the lock (see
   *  `leftTheIndex`, which reports those the rename really carried). */
  leftIndex: MovedPath[];
  canvasPaths: string[];
  lockPaths: string[];
  movedNewPathByOld: Map<string, string>;
  movedLower: Map<string, string>;
}

type Under = { path: string; kind: 'note' | 'asset' }[];

/** The `failed[]` text for a source whose links were left as they are. */
export function changedWhileMoving(newPaths: Iterable<string>): string {
  return (
    `changed while the move ran; its links to ${[...new Set(newPaths)].join(', ')} were not ` +
    'updated: re-read the note and fix them'
  );
}

/** The `failed[]` text for a source whose current link the name tables resolve elsewhere. */
export function linkIndexDisagreed(newPaths: Iterable<string>): string {
  return (
    `the link index disagreed about this note; its links to ${[...new Set(newPaths)].join(', ')} ` +
    'were not updated: re-read the note and fix them'
  );
}

/** The `failed[]` text for a source the link graph did not list although its own links name
 *  the moved note (found by the scan in `replanInLock`, and not listed after a rebuild either). */
export function linkIndexMissed(newPaths: Iterable<string>): string {
  return (
    `the link index did not list this note's links to ${[...new Set(newPaths)].join(', ')}; ` +
    'they were not updated: re-read the note and fix them'
  );
}

/** A link the graph did not list although its note's own entry holds it and the name tables
 *  resolve it to a moved path, with the path it moves to. */
interface MissedLink {
  source: string;
  link: LinkRef;
  newPath: string;
}

/**
 * The graph's plan, the scan for links it did not list, and (when the scan finds any) one full
 * rebuild and the plan again, in one synchronous step: used by both plans (`planMove` before the
 * lock, `replanInLock` under it). `build` reads the graph's backlinks and returns the links it
 * listed (and, optionally, the sources it already refused, which the scan leaves out: they are
 * reported anyway). One path-free warning when the scan found something, a second when the
 * rebuilt graph still does not list it. `foundFirst` is the sources the first scan found: they
 * were missed by the graph this plan started from, whatever happens to them next.
 */
function planWithScan<
  P extends { listed: ReadonlySet<LinkRef>; refused?: ReadonlyMap<string, unknown> },
>(
  tc: ToolContext,
  moved: MovedPath[],
  enabled: boolean,
  build: () => P,
): { plan: P; foundFirst: Set<string>; missed: MissedLink[] } {
  const unlisted = (p: P) =>
    enabled ? scanBacklinks(tc, moved, p.listed).filter((f) => !p.refused?.has(f.source)) : [];
  let plan = build();
  const found = unlisted(plan);
  if (found.length === 0) return { plan, foundFirst: new Set(), missed: [] };
  tc.warn(
    `vault_move: ${found.length} link(s) the link graph did not list were found by a scan of ` +
      'the index; the graph was rebuilt and the plan made again',
  );
  tc.runtime.graph.refresh();
  plan = build();
  const missed = unlisted(plan);
  if (missed.length > 0) {
    tc.warn(
      `vault_move: ${missed.length} link(s) were still not listed by the rebuilt link graph; ` +
        'those notes were reported in failed[], not rewritten',
    );
  }
  return { plan, foundFirst: new Set(found.map((f) => f.source)), missed };
}

/**
 * Every link of every indexed note that resolves to one of the `moved` paths, found without the
 * graph's backlink tables: the index's own entries, a cheap filter on the last segment of the
 * target, then `graph.resolve`. The filter is a superset of what resolution accepts (see
 * `lookupOf`): a target reaches a moved path only through its note key (`norm(stripMd(target))`,
 * by path or by base name, both ending in the file's name without `.md`) or its asset key
 * (`norm(target)`, ending in the file's full name), and the last path segment of either key is
 * the target's last segment, lowercased, with or without a `.md`. So a link passes when its last
 * segment, lowercased, with and without `.md`, is the moved file's name with or without `.md`.
 * Only the links the graph did not list are returned: a listed one was already resolved and
 * checked by the caller, and is skipped before the (costlier) resolution.
 */
function scanBacklinks(
  tc: ToolContext,
  moved: MovedPath[],
  listed: ReadonlySet<LinkRef>,
): MissedLink[] {
  const { index, graph } = tc.runtime;
  const names = new Set<string>();
  for (const m of moved) {
    names.add(norm(baseName(m.oldPath)));
    names.add(norm(stripMd(baseName(m.oldPath))));
  }
  const found: MissedLink[] = [];
  const byOld = new Map(moved.map((m) => [m.oldPath, m.newPath]));
  for (const entry of index.all()) {
    for (const link of entry.links) {
      const target = link.target.trim();
      if (target === '') continue;
      const last = norm(target.slice(target.lastIndexOf('/') + 1));
      if (!names.has(last) && !names.has(stripMd(last))) continue;
      // Listed by the graph, so already resolved and checked against its moved path.
      if (listed.has(link)) continue;
      const r = graph.resolve(link.target, entry.path, {
        heading: link.heading,
        block: link.block,
      });
      if (r.status !== 'resolved') continue;
      const newPath = byOld.get(r.path);
      if (newPath !== undefined) {
        found.push({ source: entry.path, link, newPath });
      }
    }
  }
  return found;
}

/** The paths this move renames, from the index as it is now. */
function movedPaths(tc: ToolContext, src: string, dst: string, under: Under) {
  const { index } = tc.runtime;
  const isNote = index.get(src) !== undefined;
  const isAsset = !isNote && index.assets().has(src);
  const moved: MovedPath[] =
    isNote || isAsset
      ? [{ oldPath: src, newPath: dst, kind: isNote ? 'note' : 'asset' }]
      : under.map((entry) => ({
          oldPath: entry.path,
          newPath: `${dst}/${entry.path.slice(src.length + 1)}`,
          kind: entry.kind,
        }));
  return { isNote, isAsset, moved };
}

/**
 * The first plan, made before the lock: it only chooses the lock set (the moved paths old and
 * new, every note the graph says links to them, every canvas). What is applied is planned again
 * under that lock by `replanInLock`. Nothing here mutates the vault.
 */
export async function planMove(
  tc: ToolContext,
  src: string,
  dst: string,
  under: Under,
  updateLinks: boolean | undefined,
): Promise<MovePlan> {
  const { adapter, graph } = tc.runtime;
  const { isNote, isAsset, moved } = movedPaths(tc, src, dst, under);
  const effectiveUpdateLinks = updateLinks ?? (isNote || isAsset || under.length > 0);

  // Every note linking to a moved path, from the graph (O(backlinks), not O(vault)). Same-file
  // anchors (`[[#x]]`, target '') carry no path and are never rewritten.
  const sources = new Set<string>();
  if (effectiveUpdateLinks) {
    // The graph as it stands, with no full rebuild first (ADR 0010, decision 7). What guards
    // what, from the graph's side:
    // - a backlink that is not one of its note's current `LinkRef`s, or that the name tables do
    //   not resolve to the moved path (the backlink tables and the name tables disagree), is
    //   refused and reported (`replanInLock`);
    // - an error in the name tables themselves is guarded only by the oracle tests
    //   (tests/vault/graph-incremental.test.ts, the planner's own included);
    // - a backlink the graph misses is found by the scan of the index, here and again under
    //   the lock (`planWithScan`); a link missing from its note's own entry is not guarded.
    // Whatever the graph says, only text with the planned hash is spliced, never at overlapping
    // spans (`applyLinkRewrites`, `rewriteLinks`).
    // The scan runs here too, outside the lock, so that a source the graph missed is in the
    // lock set and is rewritten under it like any other backlink.
    const { plan, missed } = planWithScan(tc, moved, true, () => {
      const listed = new Set<LinkRef>();
      const sources = new Set<string>();
      // Sources with a listed link that is not one of their entry's own (the guard under the
      // lock refuses and reports them): the scan leaves them out, as it does there.
      const refused = new Map<string, true>();
      const entryLinks = new Map<string, ReadonlySet<LinkRef>>();
      for (const m of moved) {
        for (const bl of graph.backlinks(m.oldPath)) {
          if (bl.link.target === '') continue;
          listed.add(bl.link);
          sources.add(bl.source);
          let links = entryLinks.get(bl.source);
          if (links === undefined) {
            links = new Set(tc.runtime.index.get(bl.source)?.links);
            entryLinks.set(bl.source, links);
          }
          if (!links.has(bl.link)) refused.set(bl.source, true);
        }
      }
      return { listed, sources, refused };
    });
    for (const source of plan.sources) sources.add(source);
    // Still missed after the rebuild: locked anyway, the plan under the lock reports it.
    for (const f of missed) sources.add(f.source);
  }

  const canvasPaths = effectiveUpdateLinks
    ? (await adapter.list('', { depth: Number.POSITIVE_INFINITY, glob: '**/*.canvas' })).map(
        (e) => e.path,
      )
    : [];

  // A folder move must also lock everything currently known to live inside it (see
  // entriesUnder's doc comment in manage.ts) *and* the new path each of those files ends up at
  // — a moved note that links to another moved note is rewritten at its new path, which is a
  // different lock key from its old one — plus every source note this call may rewrite and
  // every canvas it may touch. Deduped because a canvas inside a moved folder is in both lists.
  const lockPaths = [
    ...new Set([
      src,
      dst,
      ...moved.map((m) => m.oldPath),
      ...moved.map((m) => m.newPath),
      ...sources,
      ...canvasPaths,
    ]),
  ];

  return {
    src,
    dst,
    updateLinks,
    singleFile: isNote || isAsset,
    moved,
    rewritesBySource: new Map(),
    failed: [],
    leftIndex: [],
    canvasPaths,
    lockPaths,
    movedNewPathByOld: new Map(moved.map((m) => [m.oldPath, m.newPath])),
    movedLower: new Map(moved.map((m) => [m.oldPath.toLowerCase(), m.newPath])),
  };
}

/**
 * The plan that is applied, made under the lock `first.lockPaths` and in ONE synchronous step:
 * no `await` between reading the graph's backlinks and recording the index entries they belong
 * to, so nothing can change either in between. `under` is the folder's content read under the
 * same lock (a folder that gained or lost a note since `first` moves what it holds now).
 *
 * A backlink is used only when its `LinkRef` is one of the very objects of its source's current
 * index entry, and the source's part of the plan records that entry's hash: the offsets and the
 * text they index are then known to belong together, and `applyLinkRewrites` splices only text
 * with that hash. A source is not rewritten, and is reported in `failed` instead, when:
 * - one of its backlinks is not in its current entry (the graph and the index disagree), or
 *   does not resolve through the name tables to the moved path it was listed under (the
 *   backlink tables and the name tables disagree): one warning for the whole move, a count and
 *   no path; or
 * - the path it would be written at is not in the lock set (it started linking to a moved path
 *   after the first plan, so nothing serializes this write against another); or
 * - a scan of the index's own entries finds a link to a moved path that the graph did not list,
 *   and the graph, rebuilt, still does not list it (`scanBacklinks`). When only the first graph
 *   missed it, the graph is rebuilt and the plan made again, once, in this same step: one
 *   warning, a count and no path.
 */
export function replanInLock(tc: ToolContext, first: MovePlan, under: Under): MovePlan {
  const { index, graph } = tc.runtime;
  const { src, dst, updateLinks } = first;
  const { isNote, isAsset, moved } = movedPaths(tc, src, dst, under);
  const effectiveUpdateLinks = updateLinks ?? (isNote || isAsset || under.length > 0);
  const movedNewPathByOld = new Map(moved.map((m) => [m.oldPath, m.newPath]));
  const locked = new Set(first.lockPaths);

  // The plan from the graph's backlinks. Made again after a rebuild when the scan below finds a
  // link the graph did not list (one synchronous step, so nothing changes in between).
  const planFromGraph = () => {
    const rewritesBySource = new Map<string, SourceRewrites>();
    const refused = new Map<string, string[]>(); // source -> the new paths it links to
    const refuse = (source: string, newPath: string) => {
      const list = refused.get(source);
      if (list) list.push(newPath);
      else refused.set(source, [newPath]);
    };
    // Sources refused because a current link of theirs did not resolve to the moved path: the
    // note did not change, the link index disagreed, and the text says so.
    const disagreed = new Set<string>();
    // The links the graph's backlinks listed, to compare with the scan.
    const listed = new Set<LinkRef>();
    let staleLinks = 0;
    if (effectiveUpdateLinks) {
      const current = new Map<string, ReadonlySet<LinkRef> | null>();
      for (const m of moved) {
        for (const bl of graph.backlinks(m.oldPath)) {
          if (bl.link.target === '') continue;
          listed.add(bl.link);
          let links = current.get(bl.source);
          if (links === undefined) {
            const entry = index.get(bl.source);
            links = entry ? new Set(entry.links) : null;
            current.set(bl.source, links);
            if (entry) rewritesBySource.set(bl.source, { hash: entry.hash, rewrites: [] });
          }
          // The link must be one of the very objects of the source's current entry (so its
          // offsets index the text with the recorded hash), and resolving it again through the
          // name tables must give the moved path (so the backlink tables and the name tables
          // agree on where it points). Either failing means the graph's answer is wrong: the
          // note is refused.
          const resolved =
            links === null || !links.has(bl.link)
              ? undefined
              : graph.resolve(bl.link.target, bl.source, {
                  heading: bl.link.heading,
                  block: bl.link.block,
                });
          if (resolved?.status !== 'resolved' || resolved.path !== m.oldPath) {
            staleLinks += 1;
            if (resolved !== undefined) disagreed.add(bl.source);
            refuse(bl.source, m.newPath);
            continue;
          }
          const actualPath = movedNewPathByOld.get(bl.source) ?? bl.source;
          if (!locked.has(actualPath)) {
            refuse(bl.source, m.newPath);
            continue;
          }
          rewritesBySource.get(bl.source)?.rewrites.push({ link: bl.link, newPath: m.newPath });
        }
      }
    }
    return { rewritesBySource, refused, disagreed, listed, staleLinks };
  };

  const scanned = planWithScan(tc, moved, effectiveUpdateLinks, planFromGraph);
  const { plan } = scanned;
  // Sources the graph did not list: still unlisted after the rebuild, or listed by it only now
  // and refused for a reason that is the miss's own (not in the lock set).
  const missed = new Set(scanned.missed.map((f) => f.source));
  for (const f of scanned.missed) {
    const list = plan.refused.get(f.source);
    if (list) list.push(f.newPath);
    else plan.refused.set(f.source, [f.newPath]);
  }
  for (const source of scanned.foundFirst) if (plan.refused.has(source)) missed.add(source);
  const { rewritesBySource, refused, disagreed, staleLinks } = plan;

  const failed: { path: string; error: string }[] = [];
  // A path the first plan moved that the index no longer holds: a watcher event during another
  // program's save can drop it for a moment, or another tool call deleted or moved it while this
  // one waited. Whether the rename carried it is known only after the rename (`leftTheIndex`).
  const leftIndex: MovedPath[] = [];
  if (first.updateLinks ?? first.moved.length > 0) {
    const stillMoved = new Set(moved.map((m) => m.oldPath));
    for (const m of first.moved) if (!stillMoved.has(m.oldPath)) leftIndex.push(m);
  }
  for (const [source, newPaths] of refused) {
    const planned = rewritesBySource.get(source);
    for (const r of planned?.rewrites ?? []) newPaths.push(r.newPath);
    rewritesBySource.delete(source);
    failed.push({
      path: movedNewPathByOld.get(source) ?? source,
      error: disagreed.has(source)
        ? linkIndexDisagreed(newPaths)
        : missed.has(source)
          ? linkIndexMissed(newPaths)
          : changedWhileMoving(newPaths),
    });
  }
  for (const [source, planned] of rewritesBySource) {
    if (planned.rewrites.length === 0) rewritesBySource.delete(source);
  }
  if (staleLinks > 0) {
    tc.warn(
      `vault_move: ${staleLinks} link(s) from the link graph were not in their note's current ` +
        'index entry or did not resolve to the moved path; those notes were reported in ' +
        'failed[], not rewritten',
    );
  }

  return {
    ...first,
    singleFile: isNote || isAsset,
    moved,
    rewritesBySource,
    failed,
    leftIndex,
    movedNewPathByOld,
    movedLower: new Map(moved.map((m) => [m.oldPath.toLowerCase(), m.newPath])),
  };
}

/**
 * After the rename: the `failed` entries for paths the first plan moved and the plan under the
 * lock no longer saw, for each one that is at its new path now (the rename carried it, but
 * nothing knew what links to it). One that is not there (deleted or moved away by another call
 * while the move waited) is not reported: there is nothing to fix links to.
 */
export async function leftTheIndex(
  tc: ToolContext,
  plan: MovePlan,
): Promise<{ path: string; error: string }[]> {
  const { adapter } = tc.runtime;
  const entries: { path: string; error: string }[] = [];
  for (const m of plan.leftIndex) {
    let there: boolean;
    try {
      there = adapter.exists
        ? await adapter.exists(m.newPath)
        : (await adapter.hashOf(m.newPath)) !== null;
    } catch {
      there = true; // cannot tell: say so rather than stay silent
    }
    if (!there) continue;
    entries.push({
      path: m.newPath,
      error:
        'left the index while the move ran (another program or another tool call was changing ' +
        'it); it was moved, but links to it were not updated: find and fix them by hand',
    });
  }
  return entries;
}

/**
 * Rewrites wikilinks/markdown links in the planned source notes and file nodes in the planned
 * canvases, after the rename itself has happened. Must run inside the lock taken over
 * `plan.lockPaths`. Per-file failures (CONFLICT, unparseable canvas, …) land in `failed` and
 * never abort the loop — the move itself has already happened.
 */
export async function applyLinkRewrites(
  tc: ToolContext,
  plan: MovePlan,
): Promise<{
  linksUpdated: { path: string; count: number }[];
  failed: { path: string; error: string }[];
}> {
  const { adapter, index, graph } = tc.runtime;
  const { rewritesBySource, canvasPaths, movedNewPathByOld, movedLower } = plan;
  const linksUpdated: { path: string; count: number }[] = [];
  const failed: { path: string; error: string }[] = [...plan.failed];

  if (rewritesBySource.size > 0) {
    // Does the moved note/asset's bare basename still lead to it, and to it alone, after the move?
    // (Reuses VaultGraph's own resolution rules instead of re-implementing them.) Computed once
    // per distinct new path before the loop: the loop's own writes never change which names exist.
    const basenameUnique = new Map<string, boolean>();
    for (const { rewrites } of rewritesBySource.values()) {
      for (const { newPath } of rewrites) {
        if (basenameUnique.has(newPath)) continue;
        const bare = isMarkdownPath(newPath) ? baseName(newPath.slice(0, -3)) : baseName(newPath);
        // Unique only when the bare name leads to the moved file itself: it can resolve to
        // another note when the moved one is not in the index at this moment.
        const lead = graph.resolve(bare, newPath);
        basenameUnique.set(newPath, lead.status === 'resolved' && lead.path === newPath);
      }
    }

    for (const [source, { hash, rewrites }] of rewritesBySource) {
      // A moved note that itself links to another moved note is written at its *new* path — by
      // now it has already moved.
      const actualPath = movedNewPathByOld.get(source) ?? source;
      try {
        // The offsets belong to the text with `hash` (see replanInLock): anything else on disk
        // now, whether a write the index has seen or one it has not, is left exactly as it is.
        const note = await adapter.read(actualPath);
        if (note.hash !== hash) {
          failed.push({
            path: actualPath,
            error: changedWhileMoving(rewrites.map((r) => r.newPath)),
          });
          continue;
        }
        const targetRewrites: TargetRewrite[] = rewrites.map(({ link, newPath }) => ({
          link,
          newTarget: newTargetText(link, newPath, {
            fromPath: actualPath,
            basenameUnique: basenameUnique.get(newPath) === true,
          }),
        }));
        const newContent = rewriteLinks(note.content, targetRewrites);
        if (newContent === note.content) continue;
        const written = await adapter.write(actualPath, newContent, { expectedHash: hash });
        index.applyNote(written);
        linksUpdated.push({ path: actualPath, count: targetRewrites.length });
      } catch (error) {
        if (error instanceof OverlappingLinksError) {
          const to = [...new Set(rewrites.map((r) => r.newPath))].join(', ');
          failed.push({
            path: actualPath,
            error: `two links to ${to} overlap; not updated: fix them by hand`,
          });
        } else if (error instanceof VaultError) {
          failed.push({ path: actualPath, error: failedEntryMessage(error) });
        } else {
          throw error;
        }
      }
    }
  }

  for (const canvasPath of canvasPaths) {
    // A moved .canvas file itself is listed at its old path (collected before the move).
    const actualCanvasPath = movedNewPathByOld.get(canvasPath) ?? canvasPath;
    // Same contract as the note loop above: one canvas the server cannot parse (an empty
    // object, a format from a newer Obsidian) is reported in failed[] — it must never abort a
    // move that has already renamed files and rewritten notes.
    try {
      const file = await adapter.read(actualCanvasPath);
      const canvas = parseCanvas(file.content);
      const { canvas: rewritten, count } = rewriteFileNodes(canvas, movedLower);
      // file.hash is the hash of exactly the bytes parsed above, read inside the lock: a
      // concurrent edit that slipped in fails with CONFLICT instead of being clobbered.
      if (count > 0) {
        await adapter.write(actualCanvasPath, serializeCanvas(rewritten), {
          expectedHash: file.hash,
        });
      }
    } catch (error) {
      if (error instanceof VaultError) {
        failed.push({ path: actualCanvasPath, error: failedEntryMessage(error) });
      } else {
        throw error;
      }
    }
  }

  return { linksUpdated, failed };
}
