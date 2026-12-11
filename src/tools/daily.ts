import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DOCUMENT_RESULT_SIZE_HINT_CHARS } from '../storage/limits.ts';
import { VaultError } from '../storage/types.ts';
import {
  DEFAULT_DAILY_TEMPLATE,
  formatInVaultZone,
  parseDateArg,
  renderDailyTemplate,
  resolveDailyNotePath,
} from '../vault/daily-notes.ts';
import { APPEND_ONLY, READ_ONLY } from './annotations.ts';
import { applyNote, locked, type ToolContext } from './register.ts';
import {
  boundedFrontmatter,
  clampText,
  FRONTMATTER_TOO_LARGE_HINT,
  guarded,
  joinHints,
  okDocument,
  okJson,
} from './results.ts';

const DateArg = z
  .string()
  .optional()
  .describe('Calendar day as YYYY-MM-DD in the vault timezone. Defaults to today.');

export function registerDailyTools(server: McpServer, tc: ToolContext): void {
  const { adapter, settings, now } = tc.runtime;
  const daily = settings.dailyNotes;

  function resolve(dateArg: string | undefined): { path: string; date: string; when: Date } {
    const when = parseDateArg(dateArg, now(), daily.timezone);
    return {
      path: resolveDailyNotePath(daily, when),
      date: formatInVaultZone(when, 'yyyy-MM-dd', daily.timezone),
      when,
    };
  }

  server.registerTool(
    'vault_daily_note_path',
    {
      title: 'Daily note path',
      description:
        'Resolve the path of the daily note for a date (default today, vault timezone) and whether it exists.',
      inputSchema: z.strictObject({ date: DateArg }),
      outputSchema: z.looseObject({ path: z.string(), date: z.string(), exists: z.boolean() }),
      annotations: READ_ONLY,
    },
    ({ date }) =>
      guarded(tc.log, async () => {
        const { path, date: day } = resolve(date);
        let exists = true;
        try {
          await adapter.read(path);
        } catch (error) {
          if (error instanceof VaultError && error.code === 'NOT_FOUND') exists = false;
          else throw error;
        }
        return okJson({ path, date: day, exists });
      }),
  );

  server.registerTool(
    'vault_daily_note_read',
    {
      title: 'Read daily note',
      description:
        'Read the daily note for a date (default today). Fails with NOT_FOUND when it does not exist — it never creates one; use vault_daily_note_append to create. A final "[brainstem] …" content block is metadata (path, hash), never part of the note.',
      inputSchema: z.strictObject({ date: DateArg }),
      outputSchema: z.looseObject({
        path: z.string(),
        date: z.string(),
        frontmatter: z.record(z.string(), z.unknown()),
        hash: z.string(),
        // As in vault_read: clients that show only structuredContent would never see the body.
        text: z.string(),
        truncated: z.boolean(),
      }),
      annotations: READ_ONLY,
      _meta: { 'anthropic/maxResultSizeChars': DOCUMENT_RESULT_SIZE_HINT_CHARS },
    },
    ({ date }) =>
      guarded(tc.log, async () => {
        const { path, date: day } = resolve(date);
        const note = await adapter.read(path);
        const clamped = clampText(note.content);
        const fm = boundedFrontmatter(note.frontmatter);
        return okDocument(
          {
            path,
            date: day,
            ...fm,
            ...joinHints(fm.frontmatterOmitted && FRONTMATTER_TOO_LARGE_HINT),
            hash: note.hash,
            text: clamped.text,
            truncated: clamped.truncated,
          },
          clamped.text,
          { path, hash: note.hash, truncated: clamped.truncated },
        );
      }),
  );

  server.registerTool(
    'vault_daily_note_append',
    {
      title: 'Append to daily note',
      description:
        'Append text to the daily note for a date (default today), creating it from the configured template (default: frontmatter with type/date plus a title) when missing.',
      inputSchema: z.strictObject({ content: z.string().min(1), date: DateArg }),
      outputSchema: z.looseObject({ path: z.string(), created: z.boolean(), hash: z.string() }),
      annotations: APPEND_ONLY,
    },
    ({ content, date }) =>
      guarded(tc.log, async () => {
        const { path, when } = resolve(date);
        return locked(tc, [path], async () => {
          let created = false;
          try {
            await adapter.read(path);
          } catch (error) {
            if (!(error instanceof VaultError && error.code === 'NOT_FOUND')) throw error;
            created = true;
            const templateSource =
              daily.template && daily.template.trim() !== ''
                ? daily.template
                : DEFAULT_DAILY_TEMPLATE;
            await adapter.write(path, renderDailyTemplate(templateSource, when, daily));
          }
          const note = await adapter.append(path, content);
          applyNote(tc, note);
          return okJson(
            { path, created, hash: note.hash },
            `${created ? 'Created and appended to' : 'Appended to'} ${path}.`,
          );
        });
      }),
  );
}
