import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HTTP_DRAIN_MS,
  HTTP_INDEX_CACHE_SAVE_BUDGET_MS,
  HTTP_SHUTDOWN_TIMEOUT_MS,
} from '../src/storage/limits.ts';

/**
 * compose.yaml whitelists the environment of the app container: a setting documented in
 * .env.example that is not passed through is dead configuration under Docker, and nothing else
 * notices. Settings that are deliberately not passed (or are not the app's) are listed here.
 */
const NOT_FOR_THE_APP = new Set([
  'TUNNEL_TOKEN', // the tunnel container's
  'HOST_UID', // compose `user:`
  'HOST_GID',
  'BIND_ADDRESS', // compose `ports:` (the host side of the published port), not the app's
  'BRAINSTEM_IMAGE', // image selection
  'BRAINSTEM_IMAGE_TAG',
  'BRAINSTEM_TUNNEL_IMAGE',
  'BRAINSTEM_STATE_HOME', // stdio only — the HTTP server (this container) always keeps its
  // state inside the bind-mounted vault, never in a machine-local folder
]);

describe('compose.yaml passes every documented setting to the app', () => {
  it('each key of .env.example is in the app environment, or deliberately excluded', () => {
    const keys = [
      ...readFileSync('.env.example', 'utf8').matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm),
    ].map((m) => m[1] as string);
    expect(keys.length).toBeGreaterThan(10);
    const compose = readFileSync('compose.yaml', 'utf8');
    const app = compose.slice(compose.indexOf('  app:'), compose.indexOf('  tunnel:'));
    const missing = keys.filter(
      (k) => !NOT_FOR_THE_APP.has(k) && !new RegExp(`^\\s+${k}:`, 'm').test(app),
    );
    expect(missing).toEqual([]);
  });
});

/** The app service's published `ports:` entries, for either line ending (a Windows checkout has CRLF). */
function appPorts(compose: string): string[] {
  const app = compose.slice(compose.indexOf('  app:'), compose.indexOf('  tunnel:'));
  const block = app.match(/^\s+ports:[ \t]*\r?\n((?:[ \t]+- .*\r?\n)+)/m)?.[1] ?? '';
  return [...block.matchAll(/-\s+"([^"]*)"/g)].map((m) => m[1] as string);
}

describe('the published port', () => {
  it('is published on the loopback interface unless BIND_ADDRESS says otherwise', () => {
    const compose = readFileSync('compose.yaml', 'utf8');
    const lf = compose.replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Compose interpolation text
    const expected = ['${BIND_ADDRESS:-127.0.0.1}:${PORT:-3000}:3000'];
    expect(appPorts(compose)).toEqual(expected);
    expect(appPorts(lf)).toEqual(expected);
    expect(appPorts(crlf)).toEqual(expected);
  });

  it('documents BIND_ADDRESS in .env.example', () => {
    const example = readFileSync('.env.example', 'utf8');
    expect(example).toMatch(/^#\s*BIND_ADDRESS=/m);
    expect(example).toMatch(/0\.0\.0\.0/);
    expect(example).toMatch(/brackets/);
  });
});

/** The app service's block of compose.yaml, LF line ends. */
function appBlock(): string {
  const compose = readFileSync('compose.yaml', 'utf8').replace(/\r\n/g, '\n');
  return compose.slice(compose.indexOf('  app:'), compose.indexOf('  tunnel:'));
}

describe('the index cache under Docker', () => {
  it('lives in the named volume brainstem-cache at /cache, never a bind mount', () => {
    const compose = readFileSync('compose.yaml', 'utf8').replace(/\r\n/g, '\n');
    const app = appBlock();
    expect(app).toMatch(/^\s+BRAINSTEM_CACHE_HOME: \/cache$/m);
    expect(app).toMatch(/^\s+BRAINSTEM_INDEX_CACHE: \$\{BRAINSTEM_INDEX_CACHE:-\}$/m);
    expect(app).toMatch(/^\s+- "brainstem-cache:\/cache"$/m);
    // declared at the top level, so compose makes (and `down` keeps) a named volume
    expect(compose).toMatch(/^volumes:\n {2}brainstem-cache:/m);
  });

  it("mixes the host's vault path into the cache key: /vault is the same path for every vault", () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Compose interpolation text
    expect(appBlock()).toContain('BRAINSTEM_CACHE_VAULT_ID: "${VAULT_PATH}"');
  });

  it('the image makes /cache writable for any user id before USER node', () => {
    const dockerfile = readFileSync('Dockerfile', 'utf8');
    const chmod = dockerfile.search(/chmod 1777 \/cache/);
    expect(chmod).toBeGreaterThan(-1);
    expect(chmod).toBeLessThan(dockerfile.indexOf('USER node'));
  });

  it('the save on close fits: drain + save budget < hard exit <= Docker stop grace', () => {
    // A stop runs, under one HTTP_SHUTDOWN_TIMEOUT_MS timer (src/main.ts): the HTTP drain (up to
    // HTTP_DRAIN_MS for an open stream, src/server.ts), then runtime.close() and its save, bounded
    // by HTTP_INDEX_CACHE_SAVE_BUDGET_MS. Docker kills the container at its stop grace.
    const grace = appBlock().match(/^\s+stop_grace_period: (\d+)s$/m)?.[1];
    const graceMs = grace === undefined ? 10_000 : Number(grace) * 1000; // Docker default: 10 s
    expect(HTTP_DRAIN_MS + HTTP_INDEX_CACHE_SAVE_BUDGET_MS).toBeLessThan(HTTP_SHUTDOWN_TIMEOUT_MS);
    expect(HTTP_SHUTDOWN_TIMEOUT_MS).toBeLessThanOrEqual(graceMs);
  });
});

describe('the index workers under Docker', () => {
  it('VAULT_INDEX_WORKERS reaches the app; empty means the default', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal Compose interpolation text
    expect(appBlock()).toContain('VAULT_INDEX_WORKERS: "${VAULT_INDEX_WORKERS:-}"');
  });
});
