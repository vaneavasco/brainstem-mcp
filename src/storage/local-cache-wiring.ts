import { promises as fs } from 'node:fs';
import os from 'node:os';
import pathPosix from 'node:path/posix';
import pathWin32 from 'node:path/win32';
import type { Logger } from '../logger.ts';
import {
  createIndexCacheHandle,
  errorCodeOf,
  type IndexCacheHandle,
  type LocalCacheEnvDeps,
  type LocalCacheFsDeps,
  resolveLocalCacheDir,
} from './local-cache.ts';
import { realpathOrClosestAncestor } from './local-state.ts';

/**
 * The machine-local index cache (`src/storage/local-cache.ts`) wired for an entry point: the
 * HTTP server (`src/main.ts`) and the stdio server (`src/stdio-main.ts`) both call
 * `wireIndexCache` and hand what it returns to `createLocalRuntime`.
 *
 * - `BRAINSTEM_INDEX_CACHE=off`: no cache, and nothing said.
 * - The folder: `BRAINSTEM_CACHE_HOME`, else the machine's default cache folder, then the vault's
 *   key (`BRAINSTEM_CACHE_VAULT_ID` mixed in when set).
 * - A folder that cannot be resolved, created or written: the server runs without a cache and
 *   logs ONE warning. The cache is a hint, never a source, so this is never a reason to stop.
 * - A save that fails later is logged once, not at every save.
 *
 * Nothing logged here carries a path: a file-system error is named by its code.
 */

export interface IndexCacheWiringFs extends LocalCacheFsDeps {
  writeFile(p: string, data: string): Promise<void>;
  rm(p: string): Promise<void>;
}

export type IndexCacheWiringDeps = LocalCacheEnvDeps & { fs: IndexCacheWiringFs };

/** `IndexCacheWiringDeps` from the real filesystem and OS; tests inject their own. */
export function realIndexCacheDeps(env: Record<string, string | undefined>): IndexCacheWiringDeps {
  return {
    env,
    platform: process.platform,
    homedir: () => os.homedir(),
    fs: {
      mkdir: (p, opts) => fs.mkdir(p, opts),
      realpath: (p) => fs.realpath(p),
      writeFile: (p, data) => fs.writeFile(p, data, { mode: 0o600 }),
      rm: (p) => fs.rm(p, { force: true }),
    },
  };
}

export interface IndexCacheWiring {
  /** Undefined: run without a cache (switched off, or its folder could not be used). */
  indexCache: IndexCacheHandle | undefined;
  /** For `createLocalRuntime`'s option of the same name. */
  onIndexCacheSaved(info: { durationMs: number; count: number; racySkipped: number }): void;
  /** For `createLocalRuntime`'s option of the same name: logs the first failure only. */
  onIndexCacheSaveError(reason: string): void;
}

type WiringLogger = Pick<Logger, 'info' | 'warn' | 'debug'>;

const WITHOUT_CACHE = 'running without an index cache';

export async function wireIndexCache(opts: {
  vaultPath: string;
  serverVersion: string;
  logger: WiringLogger;
  deps: IndexCacheWiringDeps;
}): Promise<IndexCacheWiring> {
  const { logger, deps } = opts;
  let saveErrorLogged = false;
  const callbacks = {
    onIndexCacheSaved(info: { durationMs: number; count: number; racySkipped: number }): void {
      logger.info(info, 'index cache saved');
      // A debug line, not a warning: those paths are just read from disk next boot.
      if (info.racySkipped > 0) {
        logger.debug({ racySkipped: info.racySkipped }, 'index cache save: skipped racy entries');
      }
    },
    onIndexCacheSaveError(reason: string): void {
      if (saveErrorLogged) return;
      saveErrorLogged = true;
      logger.warn(
        { reason },
        'index cache save failed; the previous cache file stays, later failures are not logged',
      );
    },
  };
  if (deps.env.BRAINSTEM_INDEX_CACHE === 'off') return { indexCache: undefined, ...callbacks };

  const mod = deps.platform === 'win32' ? pathWin32 : pathPosix;
  try {
    // Resolved as far as it exists: the HTTP server's vault folder may not have been created
    // yet (the storage adapter creates it), and nothing below a missing folder is a link.
    const vaultRealPath = await realpathOrClosestAncestor(opts.vaultPath, deps.fs.realpath, mod);
    const resolved = await resolveLocalCacheDir(vaultRealPath, deps);
    if (!resolved.ok) {
      logger.warn({ reason: resolved.reason }, WITHOUT_CACHE);
      return { indexCache: undefined, ...callbacks };
    }
    // Created is not writable: a folder left by another user id (the container's HOST_UID
    // changed), or a read-only mount. Found now, once, not at every save.
    const probe = mod.join(resolved.dir, `.write-probe-${process.pid}.tmp`);
    try {
      await deps.fs.writeFile(probe, '');
    } catch (error) {
      logger.warn(
        { reason: `the index-cache folder cannot be written (${errorCodeOf(error)})` },
        WITHOUT_CACHE,
      );
      return { indexCache: undefined, ...callbacks };
    }
    await deps.fs.rm(probe).catch(() => {});
    return {
      indexCache: createIndexCacheHandle(resolved.dir, resolved.key, opts.serverVersion),
      ...callbacks,
    };
  } catch (error) {
    logger.warn(
      { reason: `the index cache could not be set up (${errorCodeOf(error)})` },
      WITHOUT_CACHE,
    );
    return { indexCache: undefined, ...callbacks };
  }
}
