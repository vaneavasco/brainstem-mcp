import {
  type CallToolResult,
  type McpRequestContext,
  McpServer,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Logger } from '../logger.ts';
import { MAX_TOOL_INPUT_ELEMENTS } from '../storage/limits.ts';
import type { RipgrepProbe } from '../storage/ripgrep-locate.ts';
import { registerVaultTools, tracked } from '../tools/register.ts';
import { DEFAULT_INSTRUCTIONS } from '../vault/instructions.ts';
import type { RuntimeResolver } from '../vault/runtime.ts';
import { SERVER_INFO } from '../version.ts';
import { registerVaultPrompts } from './prompts.ts';

export interface FactoryDeps {
  resolveRuntime: RuntimeResolver;
  logger: Logger;
  /**
   * The `instructions` sent in the initialize result — defaults plus the
   * owner's `_brainstem/instructions.md` (see `src/vault/instructions.ts`).
   * Optional so tests and tools that don't care get the defaults.
   */
  instructions?: () => Promise<string>;
  /** When true, only tools whose annotations declare `readOnlyHint: true` are registered (see
   *  `src/tools/register.ts`'s `withIndexGate`). Defaults to false. Threaded from `Config`/
   *  `VaultConfig`'s `readOnly` by `src/app.ts` and `src/stdio-main.ts`. */
  readOnly?: boolean;
  /** Optional install settings that were invalid and fell back to a default (stdio only): in
   *  `brainstem_ping` so a wrong timezone typed into the install form is visible, not silent. */
  configWarnings?: string[];
  /** Counts other live stdio processes on this vault, on this machine (`src/storage/
   *  local-peers.ts`), at call time — stdio only; the HTTP server never sets this, so
   *  `brainstem_ping`'s `localPeers` field is absent there. */
  localPeers?: () => Promise<number>;
  /** What the entry point's one-time ripgrep probe found (`locateRipgrep`): reported in
   *  `brainstem_ping`'s `search`. Absent when the caller did not probe (tests, tools). */
  ripgrep?: RipgrepProbe;
}

const READ_ONLY_INSTRUCTIONS_SENTENCE =
  'This connection is read-only: the vault cannot be changed through it.';

const PingOutput = z.looseObject({
  server: z.string(),
  version: z.string(),
  era: z.enum(['legacy', 'modern']),
  now: z.string(),
  index: z.looseObject({
    notes: z.number(),
    builtAt: z.string(),
    /** null until the background reconcile has run at least once. */
    reconciledAt: z.string().nullable(),
    /** Serialized size of the index entries (the process heap holds about twice that). */
    bytes: z.number(),
    /** The warning line for `bytes`; nothing is evicted above it, the owner is told. */
    budgetBytes: z.number(),
    overBudget: z.boolean(),
    /** True while a deferred index build (`createLocalRuntime({ deferIndex: true })`, the stdio
     *  entrypoint) is still filling; every other vault tool but a handful of exempt reads waits
     *  for it, up to INDEX_WAIT_MS, before answering. Always false without `deferIndex`. */
    building: z.boolean(),
    /** Notes indexed so far while building; equals `total` once `building` is false. */
    indexed: z.number(),
    /** Notes the current fill found to index; 0 until the initial listing finishes. */
    total: z.number(),
    /** Notes the background build could not read (no permission, a lock held by another
     *  program, not UTF-8). They are in neither `indexed` nor `notes`; the reconcile pass picks
     *  up the ones that become readable. */
    unreadable: z.number().optional(),
    /** The vault watcher while one runs: `events` (an OS watch per folder; on Windows they
     *  share one recursive OS watch on the vault folder) or `polling`;
     *  `failed` counts folders without a live OS watch (events mode) or whose last listing failed
     *  or could not be confirmed (either mode, until a later one succeeds); the reconcile covers
     *  them. `failed` equal to `folders` means every folder counts, for one of three reasons: the
     *  vault folder itself is unreachable (renamed away, a drive that went offline); no watch could
     *  be opened at all (for example at the system's limit on watches); or a small vault whose
     *  only sub-folder fails, which counts as one of one. The count goes back down when the
     *  watcher recovers. */
    watch: z.looseObject({ mode: z.string(), folders: z.number(), failed: z.number() }).optional(),
    /** THIS boot's use of the machine-local index cache (either server — see
     *  `src/storage/local-cache.ts`); absent when no cache was configured
     *  (`BRAINSTEM_INDEX_CACHE=off`, or a cache folder that could not be used). */
    cache: z
      .looseObject({
        used: z.boolean(),
        entriesFromCache: z.number(),
        entriesRead: z.number(),
        /** Cache lines dropped while loading, for any reason (malformed JSON, wrong shape, a
         *  truncated last line, or one over the per-line byte cap) — see
         *  `src/storage/local-cache.ts`. */
        skipped: z.number(),
        rejected: z.string().optional(),
      })
      .optional(),
    /** The fill's worker threads (`src/vault/index-pool.ts`), present when it tried a pool:
     *  `used` workers started; `fellBack` when some notes were read on the main thread because
     *  the workers could not (the index is the same either way). */
    workers: z.looseObject({ used: z.number(), fellBack: z.boolean() }).optional(),
  }),
  /** True when this connection only exposes tools annotated `readOnlyHint: true` — see
   *  `FactoryDeps.readOnly`. */
  readOnly: z.boolean(),
  configWarnings: z.array(z.string()).optional(),
  /** Other live stdio processes on this vault, on this machine, counted at call time — see
   *  `FactoryDeps.localPeers`. Absent on the HTTP server. */
  localPeers: z.number().optional(),
  search: z.looseObject({
    /** Which engine `vault_search({ regex: true })` runs on: ripgrep (full syntax, faster) when
     *  a runnable ripgrep was found at boot (bundled, or on PATH), otherwise the builtin
     *  linear-time engine (a reduced syntax — see `src/vault/safe-regex.ts`). Located once, at
     *  boot; installing or removing ripgrep takes effect on the next boot, not the next call. */
    regexEngine: z.enum(['ripgrep', 'builtin']),
    /** Which ripgrep runs the search, when the entry point found one: bundled with the install,
     *  or the one on PATH. */
    ripgrep: z.looseObject({ source: z.enum(['bundled', 'path']), version: z.string() }).optional(),
    /** Why a ripgrep bundled with the install could not be run (the engine then fell back to
     *  PATH, or to the builtin). A short code or reason, never a path. */
    bundledRipgrepError: z.string().optional(),
  }),
});

/** Builds a fresh McpServer for one request (stateless per MCP 2026-07-28). */
export async function createVaultServer(
  ctx: McpRequestContext,
  deps: FactoryDeps,
): Promise<McpServer> {
  const readOnly = deps.readOnly ?? false;
  const baseInstructions = deps.instructions ? await deps.instructions() : DEFAULT_INSTRUCTIONS;
  const instructions = readOnly
    ? `${baseInstructions}\n\n${READ_ONLY_INSTRUCTIONS_SENTENCE}`
    : baseInstructions;
  const runtime = await deps.resolveRuntime(ctx);
  const server = new McpServer(SERVER_INFO, {
    instructions,
    maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    // Built per request, this server has no channel to push `notifications/tools/list_changed`
    // (or .../prompts/list_changed) on, so it must not promise to: a client that believes the
    // promise never asks again.
    capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
    // Five minutes. An hour meant that a release which added tool arguments stayed invisible to
    // connected clients well past the hour; the list is small and the same for everyone.
    cacheHints: {
      'tools/list': { ttlMs: 300_000, cacheScope: 'public' },
    },
  });

  server.registerTool(
    'brainstem_ping',
    {
      title: 'Ping',
      description:
        'Health check. Returns server name, version, protocol era, current time, and index ' +
        'state (note count, when it was built, when the background reconcile last ran, its size ' +
        'beside its budget).',
      outputSchema: PingOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    // tracked like every vault tool: a stopping server answers SHUTTING_DOWN, or finishes it
    () =>
      tracked({ runtime }, async (): Promise<CallToolResult> => {
        const indexState = runtime.indexState();
        const watchStats = runtime.adapter.watchStats?.(); // once: a stats read lists nothing, but two reads can differ
        const out = {
          server: SERVER_INFO.name,
          version: SERVER_INFO.version,
          era: ctx.era,
          now: new Date().toISOString(),
          index: {
            notes: runtime.index.size(),
            builtAt: runtime.index.builtAt.toISOString(),
            reconciledAt: runtime.index.reconciledAt?.toISOString() ?? null,
            bytes: runtime.index.byteSize(),
            budgetBytes: runtime.index.budgetBytes,
            overBudget: runtime.index.byteSize() > runtime.index.budgetBytes,
            building: !indexState.ready,
            indexed: indexState.done,
            total: indexState.total,
            ...(indexState.unreadable ? { unreadable: indexState.unreadable } : {}),
            ...(watchStats ? { watch: watchStats } : {}),
            ...(runtime.indexCacheStats() ? { cache: runtime.indexCacheStats() } : {}),
            ...(runtime.indexWorkerStats() ? { workers: runtime.indexWorkerStats() } : {}),
          },
          readOnly,
          ...(deps.configWarnings?.length ? { configWarnings: deps.configWarnings } : {}),
          ...(deps.localPeers ? { localPeers: await deps.localPeers() } : {}),
          search: {
            regexEngine: runtime.adapter.capabilities().nativeSearch ? 'ripgrep' : 'builtin',
            ...(deps.ripgrep?.location
              ? {
                  ripgrep: {
                    source: deps.ripgrep.location.source,
                    version: deps.ripgrep.location.version,
                  },
                }
              : {}),
            ...(deps.ripgrep?.bundledError
              ? { bundledRipgrepError: deps.ripgrep.bundledError }
              : {}),
          },
        };
        return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
      }),
  );

  // Not every client shows the model the initialize `instructions` (measured: the claude.ai
  // connector does not). The same text as a tool reaches any client; the descriptions of the tools
  // a conversation starts with point here.
  server.registerTool(
    'brainstem_guide',
    {
      title: 'How to use this vault',
      description:
        "How this vault is organised and how to read and edit it cheaply: the server conventions plus the owner's own instructions for this vault. Call once at the start of a conversation, before listing or searching.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () =>
      tracked(
        { runtime },
        (): CallToolResult => ({ content: [{ type: 'text', text: instructions }] }),
      ),
  );

  registerVaultTools(server, {
    runtime,
    log: (error) => deps.logger.error({ err: error }, 'tool failure'),
    warn: (message) => deps.logger.warn(message),
    readOnly,
  });
  registerVaultPrompts(server, { readOnly });
  return server;
}
