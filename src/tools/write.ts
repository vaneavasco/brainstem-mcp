import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { BINARY_MIME_ALLOWLIST, MAX_BATCH, MAX_FILE_BYTES } from '../storage/limits.ts';
import { normalizedOrRaw, normalizeVaultPath } from '../storage/path-policy.ts';
import { VaultError } from '../storage/types.ts';
import { assertExpectedHash } from '../storage/write-gate.ts';
import type { VaultGraph } from '../vault/graph.ts';
import {
  defaultCanon,
  describeUnknownHeading,
  findSection,
  hasEquivalentLine,
  hasIdenticalLine,
  insertIntoSection,
  sliceSection,
} from '../vault/sections.ts';
import { APPEND_ONLY, EDIT_IN_PLACE, OVERWRITE } from './annotations.ts';
import { ExpectedHashArg, FrontmatterSetArg, PathArg } from './args.ts';
import { applyNote, locked, type ToolContext } from './register.ts';
import {
  boundedFrontmatter,
  FRONTMATTER_TOO_LARGE_HINT,
  guarded,
  joinHints,
  okJson,
} from './results.ts';

const UniqueArg = z
  .union([z.boolean(), z.literal('line')])
  .optional()
  .describe(
    'true: skip when the section (or file) already has a line linking to the same [[target]] ' +
      '(alias/anchor ignored), or an identical line when the content has no wikilink. ' +
      '"line": skip only when an identical trimmed line already exists, ignoring links entirely — ' +
      'for event-log bullets that legitimately link the same note more than once.',
  );

/** A canon that resolves `target` relative to `fromPath` through the vault graph, falling back to
 *  `defaultCanon` when it does not resolve — so two different notes that merely share a basename
 *  are not conflated, while every textual form of the same note still canonicalises together. */
function graphCanon(graph: VaultGraph, fromPath: string): (target: string) => string {
  return (target: string) => {
    const resolution = graph.resolve(target, fromPath);
    return resolution.status === 'resolved' ? resolution.path : defaultCanon(target);
  };
}

/** Whether `region` already holds a line the incoming `content` should be deduplicated against,
 *  per the `unique` mode (`true`: same link target; `"line"`: identical trimmed line). */
function isDuplicateLine(
  unique: boolean | 'line' | undefined,
  region: string,
  content: string,
  canon: (target: string) => string,
): boolean {
  if (unique === true) return hasEquivalentLine(region, content, canon);
  if (unique === 'line') return hasIdenticalLine(region, content);
  return false;
}

function decodeBase64Strict(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, '');
  if (cleaned === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new VaultError('INVALID_INPUT', 'base64 is not valid.');
  }
  return new Uint8Array(Buffer.from(cleaned, 'base64'));
}

export function registerWriteTools(server: McpServer, tc: ToolContext): void {
  const { adapter } = tc.runtime;

  server.registerTool(
    'vault_write',
    {
      title: 'Write note',
      description: `Create or overwrite a text file (max ${MAX_FILE_BYTES} bytes). Content may start with a YAML frontmatter block. With mergeFrontmatter=true the existing frontmatter is kept and only the provided keys are changed. Prefer vault_edit or vault_append to change part of an existing note.`,
      inputSchema: z.strictObject({
        path: PathArg,
        content: z.string(),
        mergeFrontmatter: z
          .boolean()
          .optional()
          .describe('Keep existing frontmatter keys not present in the new content.'),
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({ path: z.string(), bytes: z.number(), hash: z.string() }),
      annotations: OVERWRITE,
    },
    ({ path, content, mergeFrontmatter, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = normalizeVaultPath(path);
        return locked(tc, [p], async () => {
          const note = await adapter.write(p, content, {
            mergeFrontmatter: mergeFrontmatter ?? false,
            expectedHash,
          });
          applyNote(tc, note);
          return okJson(
            { path: note.path, bytes: note.meta.size, hash: note.hash },
            `Wrote ${note.path} (${note.meta.size} bytes).`,
          );
        });
      }),
  );

  server.registerTool(
    'vault_write_binary',
    {
      title: 'Write attachment',
      description: `Store a binary attachment (image, audio, video or PDF) from base64. Allowed media types: ${[...BINARY_MIME_ALLOWLIST.keys()].join(', ')}. Max ${tc.runtime.maxBinaryBytes} bytes decoded. The file extension must match the media type.`,
      inputSchema: z.strictObject({
        path: PathArg,
        base64: z.string(),
        mimeType: z.string(),
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        bytes: z.number(),
        mimeType: z.string(),
        hash: z.string(),
      }),
      annotations: OVERWRITE,
    },
    ({ path, base64, mimeType, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = normalizeVaultPath(path);
        return locked(tc, [p], async () => {
          const bytes = decodeBase64Strict(base64);
          const hash = await adapter.writeBinary(p, bytes, mimeType, { expectedHash });
          // Track the attachment right away so `[[name.ext]]` resolves without waiting for the
          // filesystem watcher to notice the new file.
          tc.runtime.index.addAsset(p);
          return okJson(
            { path: p, bytes: bytes.byteLength, mimeType, hash },
            `Wrote ${p} (${bytes.byteLength} bytes, ${mimeType}).`,
          );
        });
      }),
  );

  server.registerTool(
    'vault_edit',
    {
      title: 'Edit note (exact-text patches)',
      description:
        'Apply ordered exact-text replacements to a file. Each "find" must occur exactly once in the current text (include surrounding context to disambiguate). Use dryRun=true to preview the unified diff without writing.',
      inputSchema: z.strictObject({
        path: PathArg,
        patches: z
          .array(z.strictObject({ find: z.string().min(1), replace: z.string() }))
          .min(1)
          .max(50),
        dryRun: z.boolean().optional(),
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        applied: z.number(),
        dryRun: z.boolean(),
        diff: z.string(),
        hash: z.string(),
      }),
      annotations: EDIT_IN_PLACE,
    },
    ({ path, patches, dryRun, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = normalizeVaultPath(path);
        return locked(tc, [p], async () => {
          // `note` is destructured out so the full Note never lands in structuredContent; its
          // hash is the pre-edit hash for a dry run and the new hash for a real edit.
          const { note, ...result } = await adapter.edit(p, patches, dryRun ?? false, {
            expectedHash,
          });
          if (!result.dryRun) applyNote(tc, note);
          const summary = result.dryRun
            ? `Dry run: ${result.applied} patch(es) would change ${result.path}.\n${result.diff}`
            : `Applied ${result.applied} patch(es) to ${result.path}.\n${result.diff}`;
          return okJson({ ...result, hash: note.hash }, summary);
        });
      }),
  );

  server.registerTool(
    'vault_append',
    {
      title: 'Append to note',
      description:
        'Append text to the end of a file (newline-terminated; created if missing). Cheaper than vault_write for adding to existing notes. With "heading" (e.g. "H1 > H2"), inserts inside that section — at its end (default) or start ("position"). "unique: true" skips (reports skipped) when the section/file already links the same [[target]] (alias/anchor ignored; any wikilink form of one note counts), or has an identical line with no link. "unique: \'line\'" skips only an identical trimmed line, ignoring links — for bullets that legitimately repeat a link.',
      inputSchema: z.strictObject({
        path: PathArg,
        content: z.string().min(1),
        heading: z
          .string()
          .optional()
          .describe('Insert inside this section (by heading path) instead of at end of file.'),
        position: z
          .enum(['start', 'end'])
          .optional()
          .describe('Where inside the section to insert, when "heading" is given. Default "end".'),
        unique: UniqueArg,
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        bytes: z.number(),
        hash: z.string(),
        skipped: z.boolean().optional(),
      }),
      annotations: APPEND_ONLY,
    },
    ({ path, content, heading, position, unique, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = normalizeVaultPath(path);
        const canon = graphCanon(tc.runtime.graph, p);
        return locked(tc, [p], async () => {
          if (heading !== undefined) {
            const note = await adapter.read(p);
            // The caller's hash is compared with what this tool read, before anything is computed.
            assertExpectedHash(p, note.hash, expectedHash);
            const range = findSection(note.content, heading);
            if (!range) {
              throw new VaultError('NOT_FOUND', describeUnknownHeading(note.content, heading));
            }
            if (isDuplicateLine(unique, sliceSection(note.content, range), content, canon)) {
              return okJson(
                { path: note.path, bytes: note.meta.size, hash: note.hash, skipped: true },
                `Skipped: "${heading}" in ${note.path} already has an equivalent line; nothing written.`,
              );
            }
            const updated = insertIntoSection(note.content, range, content, position ?? 'end');
            // The hash of the text just read, when the caller gave none: an edit another program
            // makes between that read and this write is a CONFLICT, not overwritten.
            const after = await adapter.write(p, updated, {
              expectedHash: note.hash,
            });
            applyNote(tc, after);
            return okJson(
              { path: after.path, bytes: after.meta.size, hash: after.hash },
              `Inserted into "${heading}" in ${after.path} (now ${after.meta.size} bytes).`,
            );
          }
          if (unique === true || unique === 'line') {
            let current: Awaited<ReturnType<typeof adapter.read>> | null = null;
            try {
              current = await adapter.read(p);
            } catch (error) {
              if (!(error instanceof VaultError && error.code === 'NOT_FOUND')) throw error;
            }
            if (current !== null && isDuplicateLine(unique, current.content, content, canon)) {
              assertExpectedHash(p, current.hash, expectedHash);
              return okJson(
                { path: current.path, bytes: current.meta.size, hash: current.hash, skipped: true },
                `Skipped: ${current.path} already has an equivalent line; nothing written.`,
              );
            }
          }
          const note = await adapter.append(p, content, { expectedHash });
          applyNote(tc, note);
          return okJson(
            { path: note.path, bytes: note.meta.size, hash: note.hash },
            `Appended to ${note.path} (now ${note.meta.size} bytes).`,
          );
        });
      }),
  );

  server.registerTool(
    'vault_frontmatter_update',
    {
      title: 'Update frontmatter on a note',
      description:
        'Set or remove YAML frontmatter keys on a single markdown file without touching its body.',
      inputSchema: z.strictObject({
        path: PathArg,
        set: FrontmatterSetArg.optional(),
        unset: z.array(z.string()).optional(),
        expectedHash: ExpectedHashArg,
      }),
      outputSchema: z.looseObject({
        path: z.string(),
        frontmatter: z.record(z.string(), z.unknown()),
        frontmatterOmitted: z.boolean().optional(),
        hint: z.string().optional(),
        hash: z.string(),
      }),
      annotations: OVERWRITE,
    },
    ({ path, set, unset, expectedHash }) =>
      guarded(tc.log, async () => {
        const p = normalizeVaultPath(path);
        return locked(tc, [p], async () => {
          // Read first so a missing file, encoding problem or stale hash surfaces with its real
          // error code — batchFrontmatterUpdate (below) swallows per-item errors into `failed`
          // for its own best-effort batch semantics, which would otherwise flatten that away.
          const before = await adapter.read(p);
          if (expectedHash !== undefined) {
            assertExpectedHash(p, before.hash, expectedHash);
          }
          // Re-checked inside the adapter too (defense in depth); under the same lock this is
          // guaranteed to still match, so it never changes the observable outcome above.
          const result = await adapter.batchFrontmatterUpdate([
            { path: p, set, unset, expectedHash },
          ]);
          const written = result.updatedNotes[0];
          if (!written) {
            throw new VaultError(
              'INVALID_INPUT',
              result.failed[0]?.error ?? `Failed to update ${p}.`,
            );
          }
          applyNote(tc, written);
          return okJson(
            (() => {
              const fm = boundedFrontmatter(written.frontmatter);
              return {
                path: written.path,
                ...fm,
                ...joinHints(fm.frontmatterOmitted && FRONTMATTER_TOO_LARGE_HINT),
                hash: written.hash,
              };
            })(),
            `Updated frontmatter on ${written.path}.`,
          );
        });
      }),
  );

  server.registerTool(
    'vault_batch_frontmatter_update',
    {
      title: 'Update frontmatter on several notes',
      description: `Set or remove YAML frontmatter keys on up to ${MAX_BATCH} markdown files without touching their bodies. Per-file failures are reported in "failed". For a single note use vault_frontmatter_update.`,
      inputSchema: z.strictObject({
        updates: z
          .array(
            z.strictObject({
              path: PathArg,
              set: FrontmatterSetArg.optional(),
              unset: z.array(z.string()).optional(),
              expectedHash: ExpectedHashArg,
            }),
          )
          .min(1)
          .max(MAX_BATCH),
      }),
      outputSchema: z.looseObject({
        updated: z.array(z.string()),
        failed: z.array(z.looseObject({ path: z.string(), error: z.string() })),
      }),
      annotations: OVERWRITE,
    },
    ({ updates }) =>
      guarded(tc.log, async () => {
        // Non-throwing normalization: an invalid path (reserved, traversal, ...) must still
        // land in adapter.batchFrontmatterUpdate's per-item failed[], not abort the whole
        // batch by throwing while computing lock keys.
        const paths = updates.map((u) => normalizedOrRaw(u.path));
        return locked(tc, paths, async () => {
          const result = await adapter.batchFrontmatterUpdate(updates);
          for (const n of result.updatedNotes) applyNote(tc, n);
          return okJson({ updated: result.updated, failed: result.failed });
        });
      }),
  );
}
