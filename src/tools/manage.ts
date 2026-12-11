import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  CLIENT_SAFE_RESULT_CHARS,
  MAX_DEEP_LIST_ENTRIES,
  MAX_GLOB_CHARS,
  MAX_LIST_ENTRIES,
} from '../storage/limits.ts';
import { isMarkdownPath, normalizeVaultPath, parentDir } from '../storage/path-policy.ts';
import { fitWithinBudget, roomBeside } from '../vault/budget.ts';
import { MOVE_OR_DELETE, READ_ONLY } from './annotations.ts';
import { ExpectedHashArg } from './args.ts';
import { applyLinkRewrites, leftTheIndex, planMove, replanInLock } from './move.ts';
import { locked, type ToolContext, touch } from './register.ts';
import { GUIDE_POINTER, guarded, okJson } from './results.ts';

export function registerManageTools(server: McpServer, tc: ToolContext): void {
  const { adapter, index } = tc.runtime;

  /**
   * Every indexed note or asset path nested under folder `prefix`, tagged by kind. Used both to
   * expand a folder move/delete's lock set beyond the folder path itself (so a concurrent write to
   * a file already inside the folder is serialized against the rename/delete instead of racing it
   * — a disjoint lock key would otherwise let it interleave with the rename and potentially
   * resurrect the folder, or silently lose the write) and, for `vault_move`, to know which index
   * method (`rename` vs `renameAsset`) applies to each moved path.
   */
  function entriesUnder(prefix: string): { path: string; kind: 'note' | 'asset' }[] {
    const under = (p: string): boolean => p.startsWith(`${prefix}/`);
    const notes = index
      .all()
      .filter((entry) => under(entry.path))
      .map((entry) => ({ path: entry.path, kind: 'note' as const }));
    const assets = [...index.assets()]
      .filter(under)
      .map((path) => ({ path, kind: 'asset' as const }));
    return [...notes, ...assets];
  }

  function pathsUnder(prefix: string): string[] {
    return entriesUnder(prefix).map((e) => e.path);
  }

  server.registerTool(
    'vault_list',
    {
      title: 'List folder',
      description:
        'List files and folders under a vault path (default: root, depth 1). Use depth for recursion and glob (relative to the listed folder, e.g. "**/*.md") to filter. Hidden folders such as .obsidian are never listed. Returns at most 2000 entries and 48k characters. A listing deeper than one level, over 200 entries, with sub-folders and no glob shows its shape instead (shallowest entries, files per folder in "folders"); a glob returns the paths. Counting or sizing a folder is cheaper with vault_query { pathPrefix, countOnly: true } than a deep listing. ' +
        GUIDE_POINTER,
      inputSchema: z.strictObject({
        path: z.string().optional(),
        depth: z.number().int().min(1).max(50).optional(),
        glob: z.string().max(MAX_GLOB_CHARS).optional(),
        includeFiles: z.boolean().optional(),
        includeDirs: z.boolean().optional(),
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        entries: z.array(
          z.looseObject({
            path: z.string(),
            kind: z.enum(['file', 'dir']),
            size: z.number().optional(),
            modifiedAt: z.string().optional(),
          }),
        ),
        /** Only when the listing shows its shape instead of every path (cut by the budget, or a
         *  long deep listing without a glob): every note and attachment under each listed
         *  folder, at any depth, counted from the index, whatever depth or glob was asked. */
        folders: z.array(z.looseObject({ path: z.string(), files: z.number() })).optional(),
        truncated: z.boolean(),
        hint: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    ({ path, depth, glob, includeFiles, includeDirs }) =>
      guarded(tc.log, async () => {
        const base = normalizeVaultPath(path ?? '');
        const entries = await adapter.list(base, {
          ...(depth !== undefined ? { depth } : {}),
          ...(glob !== undefined ? { glob } : {}),
          ...(includeFiles !== undefined ? { includeFiles } : {}),
          ...(includeDirs !== undefined ? { includeDirs } : {}),
        });

        // The plain form first: DFS order, no "folders". It is what a listing that fits returns,
        // unless it is a long deep one without a glob (see `shapeFirst` below).
        const plainHintFor = (shown: number) =>
          `${shown} of ${entries.length} entries shown: narrow with path, glob or depth; to count or size a folder use vault_query { pathPrefix, countOnly: true }.`;
        const plainRoom = roomBeside(
          { path: base, entries: [], truncated: true, hint: plainHintFor(entries.length) },
          CLIENT_SAFE_RESULT_CHARS,
        );
        const capped =
          entries.length > MAX_LIST_ENTRIES ? entries.slice(0, MAX_LIST_ENTRIES) : entries;
        const plainFit = fitWithinBudget(capped, plainRoom);
        const wouldTruncate = plainFit.cut || entries.length > MAX_LIST_ENTRIES;
        // A deep listing that fits is still not an answer to "what is in here": a folder of 600
        // generated pages listed at depth 2 fits the budget at 45,000 characters, and 8 of 16
        // readers paid that to learn the names of three sub-folders. Deeper than one level, with
        // no glob, a long listing shows its shape first; a glob asks for the paths themselves.
        // Only where there is a shape to show: in a flat folder the shape form would return fewer
        // paths than a shallow listing and nothing in exchange.
        const shapeFirst =
          (depth ?? 1) > 1 &&
          glob === undefined &&
          entries.length > MAX_DEEP_LIST_ENTRIES &&
          entries.some((e) => e.kind === 'dir');

        if (!wouldTruncate && !shapeFirst) {
          return okJson({ path: base, entries: plainFit.kept, truncated: false });
        }

        // Truncated: shallowest first (depth, then path) so every top-level entry survives before
        // any deep one, plus a per-folder file count so the reader learns the shape of what did
        // not fit, instead of just the contents of the first big folder in DFS order.
        const depthOf = (p: string): number => {
          const rel = base === '' ? p : p.slice(base.length + 1);
          return rel.split('/').length - 1;
        };
        const ordered = [...entries].sort((a, b) => {
          const d = depthOf(a.path) - depthOf(b.path);
          return d !== 0 ? d : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
        });
        const cap = shapeFirst ? MAX_DEEP_LIST_ENTRIES : MAX_LIST_ENTRIES;
        const orderedCapped = ordered.length > cap ? ordered.slice(0, cap) : ordered;

        // Counted from the index, not from this listing: a folder at the depth limit, a listing
        // without files, or a glob would otherwise report 0 files for a folder that holds
        // hundreds. `files` is every note and attachment under the folder, at any depth.
        const filesUnder = new Map<string, number>();
        const countUp = (filePath: string): void => {
          for (let dir = parentDir(filePath); dir !== ''; dir = parentDir(dir)) {
            filesUnder.set(dir, (filesUnder.get(dir) ?? 0) + 1);
          }
        };
        for (const e of index.all()) countUp(e.path);
        for (const asset of index.assets()) countUp(asset);
        const allFolders = entries
          .filter((e) => e.kind === 'dir')
          .map((e) => ({ path: e.path, files: filesUnder.get(e.path) ?? 0 }))
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        const hintFor = (shown: number, foldersCut: boolean) =>
          `${shown} of ${entries.length} entries shown, shallowest first` +
          (allFolders.length === 0
            ? ''
            : `; "folders" counts every file under each listed folder, at any depth, whatever glob or depth was asked${foldersCut ? ' (itself truncated too)' : ''}`) +
          `: ${allFolders.length === 0 ? 'narrow with path' : 'list one folder'}` +
          // A glob brings the paths back only when the shape rule withheld them; when the budget
          // cut the listing, a glob over the same files is cut at the same place.
          `${shapeFirst && !wouldTruncate ? ', pass glob (e.g. "**/*") for the paths themselves' : ', or a narrower glob'}` +
          ', or count with vault_query { pathPrefix, countOnly: true }.';
        // Weighed with the LONGEST hint (the "itself truncated too" variant) so the room reserved
        // for entries/folders never overshoots what the final, possibly-shorter hint leaves.
        const longestHint = hintFor(entries.length, true);
        const baseRoom = roomBeside(
          { path: base, entries: [], folders: [], truncated: true, hint: longestHint },
          CLIENT_SAFE_RESULT_CHARS,
        );
        const foldersFit = fitWithinBudget(allFolders, Math.floor(baseRoom / 4));
        const entriesRoom = roomBeside(
          {
            path: base,
            entries: [],
            ...(allFolders.length === 0 ? {} : { folders: foldersFit.kept }),
            truncated: true,
            hint: longestHint,
          },
          CLIENT_SAFE_RESULT_CHARS,
        );
        const entriesFit = fitWithinBudget(orderedCapped, entriesRoom);

        return okJson({
          path: base,
          entries: entriesFit.kept,
          ...(allFolders.length === 0 ? {} : { folders: foldersFit.kept }),
          truncated: true,
          hint: hintFor(entriesFit.kept.length, foldersFit.cut),
        });
      }),
  );

  server.registerTool(
    'vault_move',
    {
      title: 'Move or rename',
      description:
        'Move or rename a file or folder inside the vault. Fails if the destination already exists. ' +
        'By default, wikilinks, markdown links and canvas file nodes elsewhere in the vault that point ' +
        'at the moved note(s) are rewritten to the new location (mirroring Obsidian); set ' +
        'updateLinks:false to restore the old behaviour of never rewriting them. Links whose target is ' +
        'ambiguous are reported, never guessed, and left untouched; a note that changes while the move ' +
        'runs is listed in failed, not rewritten. expectedHash is only honoured when ' +
        'moving a single file (not a folder).',
      inputSchema: z.strictObject({
        from: z.string(),
        to: z.string(),
        expectedHash: ExpectedHashArg,
        updateLinks: z
          .boolean()
          .optional()
          .describe(
            'Rewrite links to the moved note(s)/attachment(s) in other notes and canvas file ' +
              'nodes. Default: true when moving a markdown note, an attachment, or a folder ' +
              'containing either; false otherwise.',
          ),
      }),
      outputSchema: z.looseObject({
        from: z.string(),
        to: z.string(),
        hash: z.string().nullable(),
        linksUpdated: z.array(z.looseObject({ path: z.string(), count: z.number() })),
        failed: z.array(z.looseObject({ path: z.string(), error: z.string() })),
      }),
      annotations: MOVE_OR_DELETE,
    },
    ({ from, to, expectedHash, updateLinks }) =>
      guarded(tc.log, async () => {
        const src = normalizeVaultPath(from);
        const dst = normalizeVaultPath(to);
        // entriesUnder: folder contents, tagged by kind — empty when src is a single file.
        // The first plan only chooses the lock set; the plan that is applied is made again under
        // the lock, synchronously, right before the rename (see replanInLock in move.ts).
        const first = await planMove(tc, src, dst, entriesUnder(src), updateLinks);
        return locked(tc, first.lockPaths, async () => {
          const plan = replanInLock(tc, first, entriesUnder(src));
          await adapter.move(src, dst, { expectedHash });

          // Keep the index coherent for a single note/asset or a whole folder — unconditionally,
          // independent of link rewriting.
          // What a file is follows its path (a fresh build files `.md` as a note, anything else
          // as an attachment), so a move that changes the extension across that line changes
          // what the index holds: the note entry goes and the attachment is added, or the
          // attachment goes and the note is read below.
          for (const m of plan.moved) {
            const toNote = isMarkdownPath(m.newPath);
            if (m.kind === 'note' && toNote) index.rename(m.oldPath, m.newPath);
            else if (m.kind === 'note') {
              index.remove(m.oldPath);
              index.addAsset(m.newPath);
            } else if (toNote) index.removeAsset(m.oldPath);
            else index.renameAsset(m.oldPath, m.newPath);
          }
          // From here on the move has happened: a READ that fails (a file another program holds
          // open, no permission) must not turn it into a failed call. Such a note is read by the
          // watcher or the reconcile later; nothing about its links went wrong.
          let unread = 0;
          const readQuietly = async (read: () => Promise<void>): Promise<void> => {
            try {
              await read();
            } catch {
              unread += 1;
            }
          };
          if (plan.singleFile) await readQuietly(() => touch(tc, dst));
          // A watcher refresh of an old path that began before the rename and read after it
          // found nothing and removed the entry, so the rename above had nothing to carry: read
          // every moved note the index does not hold at its new path, before the rewrites (whose
          // bare-name checks need it). A source among them keeps its plan: the plan's hash names
          // the text its offsets index, and applyLinkRewrites splices only that text.
          for (const m of plan.moved) {
            if (isMarkdownPath(m.newPath) && index.get(m.newPath) === undefined) {
              await readQuietly(() => index.refreshPath(adapter, m.newPath));
            }
          }
          if (unread > 0) {
            tc.warn(
              `vault_move: ${unread} moved note(s) could not be read after the rename; the ` +
                'index reads them at the next watcher event or reconcile',
            );
          }

          const left = await leftTheIndex(tc, plan);
          const { linksUpdated, failed } = await applyLinkRewrites(tc, {
            ...plan,
            failed: [...left, ...plan.failed],
          });

          // null for a moved folder (or a moved file that cannot be read this instant); a real
          // hash for a moved file.
          const hash = await adapter.hashOf(dst).catch(() => null);
          // Some clients show the model only this text: a note left as it was must be named here,
          // not only in `failed`.
          const shown = failed.slice(0, 5).map((f) => f.path);
          const more =
            failed.length > shown.length ? `, and ${failed.length - shown.length} more` : '';
          const summary =
            `Moved ${src} → ${dst}.` +
            (linksUpdated.length > 0 ? ` Updated links in ${linksUpdated.length} note(s).` : '') +
            (failed.length > 0
              ? ` ${failed.length} note(s) NOT updated: ${shown.join(', ')}${more}; see \`failed\` for the reason.`
              : '');
          return okJson({ from: src, to: dst, hash, linksUpdated, failed }, summary);
        });
      }),
  );

  server.registerTool(
    'vault_delete',
    {
      title: 'Delete (to trash)',
      description:
        "Soft-delete a file or folder by moving it into the vault's .trash/ folder. Requires confirm=true — call without it first only if you need the user to confirm. Nothing is erased permanently. expectedHash is only honoured when deleting a single file (not a folder).",
      inputSchema: z.strictObject({
        path: z.string(),
        confirm: z.boolean(),
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({ path: z.string(), trashed: z.boolean() }),
      annotations: MOVE_OR_DELETE,
    },
    ({ path, confirm, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = normalizeVaultPath(path);
        // A superset covering both cases: pathsUnder(p) is empty when p is a single file.
        const lockPaths = [p, ...pathsUnder(p)];
        return locked(tc, lockPaths, async () => {
          await adapter.softDelete(p, confirm, { expectedHash });
          // Keep the index coherent for both kinds of file: a single deleted note or asset, and
          // everything the index knows under a deleted folder. Assets matter as much as notes —
          // a stale asset entry keeps `[[img.png]]` resolving to a file that is now in .trash/.
          if (isMarkdownPath(p)) index.remove(p);
          else index.removeAsset(p);
          for (const entry of index.all())
            if (entry.path.startsWith(`${p}/`)) index.remove(entry.path);
          // Snapshot first: removeAsset mutates the set `assets()` is derived from.
          for (const assetPath of [...index.assets()])
            if (assetPath.startsWith(`${p}/`)) index.removeAsset(assetPath);
          return okJson({ path: p, trashed: true }, `Moved ${p} to .trash/.`);
        });
      }),
  );
}
