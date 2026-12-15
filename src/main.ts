import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnerResolver } from './auth/context.ts';
import { createAuth } from './auth/mount.ts';
import { FileTokenStore } from './auth/store/file-store.ts';
import { StoreCorruptError } from './auth/store/types.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { startServer } from './server.ts';
import { HTTP_INDEX_CACHE_SAVE_BUDGET_MS, HTTP_SHUTDOWN_TIMEOUT_MS } from './storage/limits.ts';
import { realIndexCacheDeps, wireIndexCache } from './storage/local-cache-wiring.ts';
import { locateRipgrep, pathRipgrepWarning } from './storage/ripgrep-locate.ts';
import { scanLeftoverJournals } from './storage/transaction.ts';
import { waitForPublicUrl, watchPublicUrl } from './tunnel/public-url-file.ts';
import { writeConnectionNote, writeInstanceFile } from './vault/connection-note.ts';
import { indexWorkersFromEnv } from './vault/index-pool.ts';
import {
  createInstructionsProvider,
  ripgrepAbsentInstructionsNote,
  writeInstructionsTemplateIfMissing,
} from './vault/instructions.ts';
import { createLocalRuntime, indexCacheHealth, watchReportOf } from './vault/runtime.ts';
import { SERVER_INFO } from './version.ts';

const PUBLIC_URL_WAIT_TIMEOUT_MS = 120_000;
const PUBLIC_URL_WAIT_POLL_MS = 1_000;
const PUBLIC_URL_WAIT_LOG_MS = 10_000;
const PUBLIC_URL_WATCH_POLL_MS = 5_000;
const SWEEP_INTERVAL_MS = 600_000;
// Each beat rewrites instance.json inside the (synced) vault, so this is a
// liveness signal, not a clock: 5 min, matched by the 15 min staleness window
// in `writeInstanceFile`.
const HEARTBEAT_INTERVAL_MS = 300_000;
// Obsidian Sync / Syncthing leave a sibling copy next to a file they can't
// merge (e.g. `state (conflict).json`, `state.sync-conflict-...json`) — we
// only ever read/write state.json itself, so a match here means a write
// raced a sync and needs the owner's attention, not ours.
const STATE_CONFLICT_RE = /^state.*(conflict|conflicted)/i;

async function main(): Promise<void> {
  // No Config yet (loadConfig needs env resolved first when PUBLIC_URL_FILE
  // is set), so this boot logger always runs at 'info' regardless of the
  // eventual LOG_LEVEL.
  const bootLogger = createLogger('info');

  let env: Record<string, string | undefined> = process.env;
  // Only a quick tunnel publishes its URL through a file: `cloudflare` mode's
  // URL is fixed by the token and `none` has none at all, so in those modes a
  // leftover `public-url` from an earlier quick run must never be read — it
  // would silently override PUBLIC_URL with a dead hostname.
  const publicUrlFile = env.TUNNEL_MODE === 'quick' ? env.PUBLIC_URL_FILE : undefined;
  if (env.PUBLIC_URL_FILE && !publicUrlFile) {
    bootLogger.warn(
      { file: env.PUBLIC_URL_FILE, tunnelMode: env.TUNNEL_MODE ?? '(unset)' },
      'PUBLIC_URL_FILE is only used when TUNNEL_MODE=quick — ignoring it',
    );
  }
  let currentPublicUrl: string | undefined;
  if (publicUrlFile) {
    bootLogger.info({ file: publicUrlFile }, 'waiting for tunnel public URL');
    const progress = setInterval(() => {
      bootLogger.info({ file: publicUrlFile }, 'still waiting for tunnel public URL');
    }, PUBLIC_URL_WAIT_LOG_MS);
    progress.unref();
    let publicUrl: string;
    try {
      publicUrl = await waitForPublicUrl(publicUrlFile, {
        timeoutMs: PUBLIC_URL_WAIT_TIMEOUT_MS,
        intervalMs: PUBLIC_URL_WAIT_POLL_MS,
      });
    } catch (error) {
      clearInterval(progress);
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
    clearInterval(progress);
    currentPublicUrl = publicUrl;
    env = {
      ...env,
      PUBLIC_URL: publicUrl,
      ALLOW_INSECURE_PUBLIC_URL: publicUrl.startsWith('https:') ? 'false' : 'true',
    };
  }

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const logger = createLogger(config.logLevel);
  if (config.storage.backend !== 'localfs') {
    logger.fatal(
      'only STORAGE_BACKEND=localfs is supported. Set STORAGE_BACKEND=localfs and VAULT_PATH.',
    );
    process.exit(1);
  }

  const stateDir = config.stateDir ?? path.join(config.storage.vaultPath, '_brainstem');

  // Once, at boot: PATH only (the HTTP server runs in Docker, which ships its own ripgrep).
  const probeStarted = Date.now();
  const ripgrep = await locateRipgrep();
  const ripgrepMs = Date.now() - probeStarted;

  // The machine-local index cache, wired as the stdio server wires it: a restart (and every
  // `./brainstem update`) starts from it instead of reading every note. Under Docker its folder is
  // the `brainstem-cache` volume (compose.yaml), never the vault. Off with BRAINSTEM_INDEX_CACHE=off;
  // a folder that cannot be used means one warning and a start without it.
  const indexCacheWiring = await wireIndexCache({
    vaultPath: config.storage.vaultPath,
    serverVersion: SERVER_INFO.version,
    logger,
    deps: realIndexCacheDeps(env),
  });

  // Lenient, as the stdio server reads it: a value it cannot read is the default, and a warning.
  const indexWorkers = indexWorkersFromEnv(env.VAULT_INDEX_WORKERS);
  if (indexWorkers.warning) {
    logger.warn(
      { setting: 'VAULT_INDEX_WORKERS' },
      `setting ${indexWorkers.kind ?? 'ignored'}: ${indexWorkers.warning}`,
    );
  }

  const runtime = await createLocalRuntime({
    vaultPath: config.storage.vaultPath,
    ripgrepPath: ripgrep.location?.path ?? null,
    settings: config.vaultSettings,
    watchPollMs: config.watchPollMs,
    stateDir,
    maxBinaryBytes: config.maxBinaryBytes,
    reconcileMs: config.reconcileMs,
    indexWorkers: indexWorkers.option,
    indexCache: indexCacheWiring.indexCache,
    // Both saves something waits for are short here: the boot's (the server does not listen
    // yet) and close()'s, which follows the HTTP drain inside the hard exit below.
    indexCacheBootSaveBudgetMs: HTTP_INDEX_CACHE_SAVE_BUDGET_MS,
    indexCacheShutdownBudgetMs: HTTP_INDEX_CACHE_SAVE_BUDGET_MS,
    onIndexCacheSaved: indexCacheWiring.onIndexCacheSaved,
    onIndexCacheSaveError: indexCacheWiring.onIndexCacheSaveError,
    onIndexOverBudget: (state) =>
      logger.warn(
        state,
        'the vault index is over its size budget: nothing is dropped, but expect about twice ' +
          'that much heap; see brainstem_ping',
      ),
    onReconcileError: () => logger.warn('index reconcile failed; the next pass will retry'),
    onWatchError: (error) => {
      const report = watchReportOf(error);
      logger[report.level](report.fields, report.message);
    },
    onReconcile: (result) => {
      // Only a reconcile that actually changed something is worth a line — never paths, just
      // what moved and how long the sweep took.
      if (result.refreshed > 0 || result.removed > 0 || result.added > 0) {
        logger.info(result, 'index reconciled');
      }
    },
  });
  logger.info(
    {
      vaultPath: config.storage.vaultPath,
      indexed: runtime.index.size(),
      indexCache: indexCacheHealth(runtime.indexCacheStats()),
      indexWorkers: runtime.indexWorkerStats(),
    },
    'vault runtime ready',
  );

  // Located once at boot by locateRipgrep and handed to the adapter; ripgrep is recommended, not
  // required — regex search still works either way through the builtin engine
  // (src/vault/safe-regex.ts) — so this is one info line, not a warning. The same fact reaches
  // the model via ripgrepAbsentInstructionsNote below and `brainstem_ping`'s
  // `search.regexEngine`.
  const nativeSearch = runtime.adapter.capabilities().nativeSearch;
  if (ripgrep.pathError) {
    logger.warn({ reason: ripgrep.pathError }, pathRipgrepWarning());
  }
  if (ripgrep.location) {
    logger.info(
      { source: ripgrep.location.source, version: ripgrep.location.version, ms: ripgrepMs },
      'ripgrep ready',
    );
  } else if (!nativeSearch) {
    logger.info(
      'ripgrep not found on PATH: regex search uses the built-in engine (a subset of the ' +
        'syntax); installing ripgrep is recommended',
    );
  }

  let store: FileTokenStore;
  try {
    store = await FileTokenStore.open(path.join(stateDir, 'state.json'));
  } catch (error) {
    if (error instanceof StoreCorruptError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  await store.sweepExpired(Date.now());
  const sweepTimer = setInterval(() => {
    void store.sweepExpired(Date.now()).catch((error: unknown) => {
      logger.error({ err: error }, 'sweepExpired failed');
    });
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  try {
    for (const entry of await fs.readdir(stateDir)) {
      if (STATE_CONFLICT_RE.test(entry)) {
        logger.warn({ file: entry }, 'possible sync-conflict copy of state file — ignored');
      }
    }
  } catch (error) {
    logger.warn({ err: error }, 'could not scan state dir for sync-conflict copies');
  }

  // A journal outlives its transaction only after a crash mid-apply or a failed cleanup. Report
  // it and leave it alone — there is deliberately no replay (spec 4.6 step 5) — but say which of
  // the two it is: telling the owner to restore the pre-images of a *committed* batch would
  // revert it, so the manifest's own `state` decides the advice. Shared with the stdio boot
  // (src/stdio-main.ts), against its own machine-local stateDir, via scanLeftoverJournals.
  try {
    for (const leftover of await scanLeftoverJournals(stateDir)) {
      logger.warn(
        {
          transaction: leftover.transaction,
          journal: leftover.journal,
          state: leftover.state,
          needsRestore: leftover.needsRestore,
        },
        `transaction journal left behind — ${leftover.message}; nothing was replayed`,
      );
    }
  } catch (error) {
    logger.warn({ err: error }, 'could not scan the transaction journal folder');
  }

  // The owner's vault-conventions note lives in the reserved state dir; seed it once so it is
  // discoverable in Obsidian next to connection.md — skipped in read-only mode, which must not
  // write into the vault on its own either (the OAuth token store below is server state, not
  // vault content, and keeps working regardless).
  if (!config.readOnly) {
    try {
      if (await writeInstructionsTemplateIfMissing(stateDir)) {
        logger.info(
          { file: path.join(stateDir, 'instructions.md') },
          'seeded owner instructions template',
        );
      }
    } catch (error) {
      logger.warn({ err: error }, 'could not seed the owner instructions template');
    }
  }
  const instructions = createInstructionsProvider(stateDir);
  const regexNote = ripgrepAbsentInstructionsNote(nativeSearch);

  const auth = createAuth(config, logger, store);
  const running = await startServer(
    config,
    logger,
    createOwnerResolver(runtime),
    auth,
    config.port,
    {
      extras: {
        notes: () => runtime.index.size(),
        reconciledAt: () => runtime.index.reconciledAt,
        indexOverBudget: () => runtime.index.byteSize() > runtime.index.budgetBytes,
        indexCache: () => indexCacheHealth(runtime.indexCacheStats()),
        instructions: () => instructions.get().then((text) => `${text}${regexNote}`),
        ripgrep,
      },
    },
  );

  // The connection note and the instance heartbeat file are both writes into the vault, so both
  // are skipped in read-only mode along with the instructions template above: a reconnect note
  // and cross-process liveness detection are conveniences, not something a read-only server may
  // do unasked.
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (!config.readOnly) {
    await writeConnectionNote(stateDir, {
      publicUrl: config.publicUrl.href,
      mcpUrl: config.mcpUrl.href,
      tunnelMode: config.tunnelMode,
      updatedAt: new Date().toISOString(),
    });

    const hostname = os.hostname();
    const startedAt = new Date().toISOString();
    const { otherHost } = await writeInstanceFile(stateDir, {
      hostname,
      startedAt,
      heartbeatAt: startedAt,
    });
    if (otherHost) {
      logger.warn(
        { otherHost },
        'another brainstem-mcp instance looks live on this vault — two processes writing the same vault can race each other',
      );
    }
    heartbeatTimer = setInterval(() => {
      void writeInstanceFile(stateDir, {
        hostname,
        startedAt,
        heartbeatAt: new Date().toISOString(),
      }).catch((error: unknown) => {
        logger.error({ err: error }, 'instance heartbeat failed');
      });
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref();
  }

  let stopWatch: (() => void) | null = null;

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    clearInterval(sweepTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    stopWatch?.();
    // The drain (HTTP_DRAIN_MS) and then runtime.close()'s cache save
    // (HTTP_INDEX_CACHE_SAVE_BUDGET_MS) fit inside this; a save that does not is dropped and the
    // previous cache file stays.
    const timer = setTimeout(() => process.exit(1), HTTP_SHUTDOWN_TIMEOUT_MS);
    running
      .close()
      .then(() => runtime.close())
      .then(() => {
        clearTimeout(timer);
        process.exit(0);
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'shutdown failed');
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  if (publicUrlFile && currentPublicUrl) {
    stopWatch = watchPublicUrl(
      publicUrlFile,
      currentPublicUrl,
      () => {
        logger.warn('tunnel URL changed — restarting');
        shutdown('tunnel-url-changed');
      },
      PUBLIC_URL_WATCH_POLL_MS,
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
