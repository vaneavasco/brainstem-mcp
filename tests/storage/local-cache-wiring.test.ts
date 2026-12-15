// The index-cache wiring both entry points share (src/storage/local-cache-wiring.ts), exercised
// the way the HTTP server uses it: the wiring, a blocking-boot runtime and createApp's /health,
// over real temp folders and real HTTP. src/main.ts itself runs at import, so these are its
// steps in its order.
import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createLogger } from '../../src/logger.ts';
import {
  type IndexCacheWiringDeps,
  realIndexCacheDeps,
  wireIndexCache,
} from '../../src/storage/local-cache-wiring.ts';
import { createLocalRuntime, indexCacheHealth } from '../../src/vault/runtime.ts';
import { createTestAuth } from '../helpers/auth.ts';
import { baseEnv } from '../helpers/env.ts';

const NOTES = 12;
const config = loadConfig(baseEnv());
let vault: string;
let cacheHome: string;
let authDir: string;

beforeEach(async () => {
  vault = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-wiring-vault-'));
  cacheHome = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-wiring-cache-'));
  authDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-wiring-auth-'));
  // Older than the cache's racy window, so the first save keeps every note.
  const past = new Date(Date.now() - 60 * 60 * 1000);
  for (let i = 0; i < NOTES; i += 1) {
    const file = path.join(vault, `notes/n${i}.md`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `---\nn: ${i}\n---\nbody ${i}`);
    await fs.utimes(file, past, past);
  }
});

afterEach(async () => {
  for (const dir of [vault, cacheHome, authDir]) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

/** A logger whose lines the test can read. */
function captureLogger(): { logger: ReturnType<typeof createLogger>; lines: () => string[] } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(...String(chunk).split('\n').filter(Boolean));
      callback();
    },
  });
  return { logger: createLogger('info', stream), lines: () => lines };
}

function warnings(lines: string[]): string[] {
  return lines.filter((line) => (JSON.parse(line) as { level: number }).level === 40);
}

/** One server start, as src/main.ts does it: wiring, blocking runtime, app; then /health. */
async function start(
  env: Record<string, string | undefined>,
  deps?: IndexCacheWiringDeps,
): Promise<{ indexCache: unknown; lines: string[] }> {
  const { logger, lines } = captureLogger();
  const wiring = await wireIndexCache({
    vaultPath: vault,
    serverVersion: 'test',
    logger,
    deps: deps ?? realIndexCacheDeps(env),
  });
  const runtime = await createLocalRuntime({
    vaultPath: vault,
    ripgrepPath: null,
    reconcileMs: 0,
    indexCache: wiring.indexCache,
    onIndexCacheSaved: wiring.onIndexCacheSaved,
    onIndexCacheSaveError: wiring.onIndexCacheSaveError,
  });
  const auth = await createTestAuth(config, authDir);
  const { app } = createApp(config, logger, async () => runtime, auth.auth, {
    indexCache: () => indexCacheHealth(runtime.indexCacheStats()),
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { vault: { indexCache: unknown } };
    return { indexCache: body.vault.indexCache, lines: lines() };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await runtime.close();
  }
}

async function cacheFiles(): Promise<string[]> {
  const entries = await fs.readdir(cacheHome, { recursive: true });
  return entries.filter((name) => /index-v\d+\.ndjson$/.test(String(name))).map(String);
}

describe('the HTTP server with the index cache', () => {
  it('a first start writes the cache and says "built"; the next start says "used"', async () => {
    const env = { BRAINSTEM_CACHE_HOME: cacheHome };
    const first = await start(env);
    expect(first.indexCache).toBe('built');
    expect(await cacheFiles()).toHaveLength(1);
    expect(warnings(first.lines)).toEqual([]);

    const second = await start(env);
    expect(second.indexCache).toBe('used');
    expect(warnings(second.lines)).toEqual([]);
  });

  it('BRAINSTEM_INDEX_CACHE=off says "off" and writes nothing', async () => {
    const { indexCache, lines } = await start({
      BRAINSTEM_CACHE_HOME: cacheHome,
      BRAINSTEM_INDEX_CACHE: 'off',
    });
    expect(indexCache).toBe('off');
    expect(await fs.readdir(cacheHome)).toEqual([]);
    expect(warnings(lines)).toEqual([]);
  });

  it('a cache folder that cannot be created: the server still answers, one warning, no path', async () => {
    const blocker = path.join(cacheHome, 'a-file');
    await fs.writeFile(blocker, 'x');
    const { indexCache, lines } = await start({ BRAINSTEM_CACHE_HOME: path.join(blocker, 'c') });
    expect(indexCache).toBe('off');
    const warned = warnings(lines);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('running without an index cache');
    expect(warned[0]).not.toContain(cacheHome);
    expect(warned[0]).not.toContain(vault);
  });

  it('a cache folder that exists but cannot be written: one warning, no cache', async () => {
    const real = realIndexCacheDeps({ BRAINSTEM_CACHE_HOME: cacheHome });
    const deps: IndexCacheWiringDeps = {
      ...real,
      fs: {
        ...real.fs,
        writeFile: async () => {
          throw Object.assign(new Error(`EACCES: permission denied, open '${cacheHome}'`), {
            code: 'EACCES',
          });
        },
      },
    };
    const { indexCache, lines } = await start({}, deps);
    expect(indexCache).toBe('off');
    const warned = warnings(lines);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('EACCES');
    expect(warned[0]).not.toContain(cacheHome);
  });

  it('two BRAINSTEM_CACHE_VAULT_ID values use two cache folders', async () => {
    const a = await start({ BRAINSTEM_CACHE_HOME: cacheHome, BRAINSTEM_CACHE_VAULT_ID: 'host-a' });
    const b = await start({ BRAINSTEM_CACHE_HOME: cacheHome, BRAINSTEM_CACHE_VAULT_ID: 'host-b' });
    expect(a.indexCache).toBe('built');
    expect(b.indexCache).toBe('built'); // not the other id's cache
    expect(await fs.readdir(cacheHome)).toHaveLength(2);
    expect(await cacheFiles()).toHaveLength(2);
  });
});

describe('wireIndexCache: saves that fail later', () => {
  it('logs the first failure only, not one line per save', async () => {
    const { logger, lines } = captureLogger();
    const wiring = await wireIndexCache({
      vaultPath: vault,
      serverVersion: 'test',
      logger,
      deps: realIndexCacheDeps({ BRAINSTEM_CACHE_HOME: cacheHome }),
    });
    expect(wiring.indexCache).toBeDefined();
    wiring.onIndexCacheSaveError('the cache file could not be written (ENOSPC)');
    wiring.onIndexCacheSaveError('the cache file could not be written (ENOSPC)');
    wiring.onIndexCacheSaveError('save exceeded its time budget');
    const warned = warnings(lines());
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('ENOSPC');
  });
});
