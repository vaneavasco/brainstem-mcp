import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { randomToken, sha256hex } from '../../src/auth/hash.ts';
import type { FileTokenStore } from '../../src/auth/store/file-store.ts';
import type { TokenRecord, TokenStore } from '../../src/auth/store/types.ts';
import { loadConfig } from '../../src/config.ts';
import { createLogger } from '../../src/logger.ts';
import { createLocalRuntime, type VaultRuntime } from '../../src/vault/runtime.ts';
import { createTestAuth } from '../helpers/auth.ts';
import { baseEnv, TEST_OWNER_SECRET } from '../helpers/env.ts';

const CLIENT = 'https://claude.ai/oauth/claude-code-client-metadata';
const REDIRECT = 'http://localhost:3118/callback';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const config = loadConfig(baseEnv());

type Tokens = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
};

/** Delegates every member to `s` except the ones in `over`. */
function wrapStore(s: FileTokenStore, over: Partial<TokenStore>): TokenStore {
  return new Proxy(s, {
    get(target, key) {
      if (key in over) return over[key as keyof TokenStore];
      const v = Reflect.get(target, key, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as unknown as TokenStore;
}

interface AppCtx {
  server: Server;
  base: string;
  root: string;
  runtime: VaultRuntime;
  store: FileTokenStore;
}

async function startApp(
  nowFn: () => number,
  wrapStore?: (s: FileTokenStore) => TokenStore,
): Promise<AppCtx> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-token-'));
  const runtime = await createLocalRuntime({ vaultPath: root, ripgrepPath: null });
  const { auth, store } = await createTestAuth(config, root, {
    now: nowFn,
    cimd: {
      resolveClient: async (id: string) =>
        id === CLIENT
          ? {
              clientId: CLIENT,
              clientName: 'Claude Code',
              redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
              fetchedAt: 0,
              expiresAt: 9e15,
            }
          : Promise.reject(new OAuthError(OAuthErrorCode.InvalidClient, 'nope')),
    },
  });
  if (wrapStore) auth.store = wrapStore(store);
  const { app } = createApp(config, createLogger('fatal'), async () => runtime, auth);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, root, runtime, store };
}

async function stopApp(ctx: AppCtx): Promise<void> {
  await new Promise<void>((resolve) => ctx.server.close(() => resolve()));
  await ctx.runtime.close();
  await fs.rm(ctx.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

let ctx: AppCtx;
let base: string;
let store: FileTokenStore;
let now: number;

beforeEach(async () => {
  now = 1_700_000_000_000;
  ctx = await startApp(() => now);
  base = ctx.base;
  store = ctx.store;
});

afterEach(async () => {
  await stopApp(ctx);
});

const q = (over: Record<string, string> = {}) =>
  new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    resource: config.mcpUrl.href,
    scope: 'vault',
    state: 'xyz',
    ...over,
  }).toString();

const formOf = (html: string) => ({
  pending_id: html.match(/name="pending_id" value="([^"]+)"/)?.[1] ?? '',
  nonce: html.match(/name="nonce" value="([^"]+)"/)?.[1] ?? '',
});

const consent = (body: Record<string, string>) =>
  fetch(`${base}/oauth/consent`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });

async function getCode(): Promise<string> {
  const html = await (await fetch(`${base}/oauth/authorize?${q()}`)).text();
  const form = formOf(html);
  const res = await consent({ ...form, action: 'approve', secret: TEST_OWNER_SECRET });
  return new URL(res.headers.get('location') ?? '').searchParams.get('code') as string;
}

const post = (body: Record<string, string>) =>
  fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });

const exchange = async (code: string): Promise<Tokens> =>
  (await (
    await post({
      grant_type: 'authorization_code',
      code,
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    })
  ).json()) as Tokens;

describe('POST /oauth/token', () => {
  it('rejects JSON bodies with 415', async () => {
    const res = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(415);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_request');
  });

  it('exchanges a code for access + refresh tokens bound to the resource', async () => {
    const code = await getCode();
    const res = await post({
      grant_type: 'authorization_code',
      code,
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      resource: 'https://brainstem.example.com/mcp',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('pragma')).toBe('no-cache');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'vault' });
    const rec = await store.getToken(sha256hex(body.access_token as string));
    expect(rec).toMatchObject({
      kind: 'access',
      resource: 'https://brainstem.example.com/mcp',
      clientName: 'Claude Code',
    });
    expect((await store.getToken(sha256hex(body.refresh_token as string)))?.kind).toBe('refresh');
    // the code is single-use
    expect(
      (
        await post({
          grant_type: 'authorization_code',
          code,
          client_id: CLIENT,
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
        })
      ).status,
    ).toBe(400);
  });

  it('rejects a wrong verifier, redirect_uri, client or resource with invalid_grant', async () => {
    const overrides: Record<string, string>[] = [
      { code_verifier: 'x'.repeat(43) },
      { redirect_uri: 'http://localhost:1/other' },
      { client_id: 'https://claude.ai/oauth/other' },
      { resource: 'https://other/mcp' },
    ];
    for (const over of overrides) {
      const code = await getCode();
      const res = await post({
        grant_type: 'authorization_code',
        code,
        client_id: CLIENT,
        redirect_uri: REDIRECT,
        code_verifier: VERIFIER,
        ...over,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    }
  });

  it('expires codes after 60 s', async () => {
    const code = await getCode();
    now += 61_000;
    expect(
      (
        await post({
          grant_type: 'authorization_code',
          code,
          client_id: CLIENT,
          redirect_uri: REDIRECT,
          code_verifier: VERIFIER,
        })
      ).status,
    ).toBe(400);
  });

  it('rotates refresh tokens with a grace window and revokes the family on reuse', async () => {
    const first = await exchange(await getCode());
    const second = (await (
      await post({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token,
        client_id: CLIENT,
      })
    ).json()) as Tokens;
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const firstFamily = (await store.getToken(sha256hex(first.refresh_token)))?.familyId;
    const secondFamily = (await store.getToken(sha256hex(second.refresh_token)))?.familyId;
    expect(secondFamily).toBe(firstFamily);
    // within grace: old refresh still works (network retry)
    now += 30_000;
    expect(
      (
        await post({
          grant_type: 'refresh_token',
          refresh_token: first.refresh_token,
          client_id: CLIENT,
        })
      ).status,
    ).toBe(200);
    // outside grace: reuse ⇒ whole family revoked
    now += 61_000;
    const reuse = await post({
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: CLIENT,
    });
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as { error: string }).error).toBe('invalid_grant');
    expect(
      (
        await post({
          grant_type: 'refresh_token',
          refresh_token: second.refresh_token,
          client_id: CLIENT,
        })
      ).status,
    ).toBe(400);
    expect((await store.getToken(sha256hex(second.access_token)))?.revokedAt).toBeTypeOf('number');
  });

  it('expired or unknown refresh tokens answer invalid_grant', async () => {
    const t = await exchange(await getCode());
    now += 91 * 24 * 3600 * 1000;
    expect(
      (
        (await (
          await post({
            grant_type: 'refresh_token',
            refresh_token: t.refresh_token,
            client_id: CLIENT,
          })
        ).json()) as { error: string }
      ).error,
    ).toBe('invalid_grant');
    expect(
      (await post({ grant_type: 'refresh_token', refresh_token: 'nope', client_id: CLIENT }))
        .status,
    ).toBe(400);
    const unsupported = await post({ grant_type: 'client_credentials' });
    expect(unsupported.status).toBe(400);
    expect(((await unsupported.json()) as { error: string }).error).toBe('unsupported_grant_type');
  });
});

describe('a reused authorization code', () => {
  // The SDK's bearer gate compares token expiry with the real clock, so these tests run
  // the injected clock from the real time (still advanced by hand where a test needs it).
  beforeEach(async () => {
    await stopApp(ctx);
    now = Date.now();
    ctx = await startApp(() => now);
    base = ctx.base;
    store = ctx.store;
  });

  const exchangeBody = (code: string, over: Record<string, string> = {}) => ({
    grant_type: 'authorization_code',
    code,
    client_id: CLIENT,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
    ...over,
  });
  const mcpStatus = async (token: string) =>
    (
      await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      })
    ).status;
  const refreshStatus = async (t: Tokens) =>
    (await post({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: CLIENT }))
      .status;

  it('a second valid exchange revokes the tokens of the first', async () => {
    const code = await getCode();
    const first = await exchange(code);
    expect(await mcpStatus(first.access_token)).not.toBe(401);
    const again = await post(exchangeBody(code));
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe('invalid_grant');
    expect(await mcpStatus(first.access_token)).toBe(401);
    expect(await refreshStatus(first)).toBe(400);
  });

  it('a second exchange that is not fully valid ends nothing', async () => {
    const overrides: Record<string, string>[] = [
      { code_verifier: 'x'.repeat(43) },
      { client_id: 'https://claude.ai/oauth/other' },
      { redirect_uri: 'http://localhost:1/other' },
      { resource: 'https://other/mcp' },
    ];
    const code = await getCode();
    const first = await exchange(code);
    for (const over of overrides) {
      const res = await post(exchangeBody(code, over));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    }
    expect(await mcpStatus(first.access_token)).not.toBe(401);
    expect(await refreshStatus(first)).toBe(200);
  });

  it('a valid second exchange after the code expired ends nothing', async () => {
    const code = await getCode();
    const first = await exchange(code);
    now += 61_000;
    const res = await post(exchangeBody(code));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    expect(await refreshStatus(first)).toBe(200);
  });

  it('a first exchange with a wrong verifier spends the code and revokes nothing', async () => {
    const before = await exchange(await getCode()); // a session that existed before
    const code = await getCode();
    const bad = await post(exchangeBody(code, { code_verifier: 'x'.repeat(43) }));
    expect(bad.status).toBe(400);
    const later = await post(exchangeBody(code));
    expect(later.status).toBe(400);
    expect(((await later.json()) as { error: string }).error).toBe('invalid_grant');
    expect(await mcpStatus(before.access_token)).not.toBe(401);
    expect(await refreshStatus(before)).toBe(200);
  });

  it('two valid exchanges of one code at once: one 200, and no token of the family works', async () => {
    const code = await getCode();
    const results = await Promise.all([post(exchangeBody(code)), post(exchangeBody(code))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = results.find((r) => r.status === 200);
    const t = (await winner?.json()) as Tokens;
    expect(await mcpStatus(t.access_token)).toBe(401);
    expect(await refreshStatus(t)).toBe(400);
  });

  describe('a refresh held just before its store step', () => {
    // The wrapper reports that the refresh reached the store, then waits for `release()`; no
    // sleep decides the order.
    let entered: Promise<void>;
    let release: () => void;
    const gated = (s: FileTokenStore): TokenStore => {
      let signal: () => void = () => {};
      entered = new Promise<void>((resolve) => {
        signal = resolve;
      });
      const open = new Promise<void>((resolve) => {
        release = resolve;
      });
      return wrapStore(s, {
        rotateRefresh: async (...args: Parameters<TokenStore['rotateRefresh']>) => {
          signal();
          await open;
          return s.rotateRefresh(...args);
        },
      });
    };
    const restartGated = async (): Promise<void> => {
      await stopApp(ctx);
      now = Date.now();
      ctx = await startApp(() => now, gated);
      base = ctx.base;
      store = ctx.store;
    };
    const stateTokens = async (): Promise<TokenRecord[]> =>
      Object.values(
        (
          JSON.parse(
            await fs.readFile(path.join(ctx.root, '_brainstem', 'state.json'), 'utf8'),
          ) as { tokens: Record<string, TokenRecord> }
        ).tokens,
      );

    /** Rejects with `what` when `p` has not settled after `ms`; never leaves a timer behind. */
    const within = async <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          p,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(what)), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    it('while /oauth/revoke runs: the refresh fails and no token is accepted', async () => {
      await restartGated();
      const first = await exchange(await getCode());
      const refresh = post({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token,
        client_id: CLIENT,
      });
      try {
        await within(entered, 5_000, 'the refresh never reached the store step');
        const revoked = await fetch(`${base}/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: first.access_token }),
        });
        expect(revoked.status).toBe(200);
      } finally {
        release();
        await refresh.catch(() => undefined); // nothing outlives the test
      }
      const res = await refresh;
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
      for (const rec of await stateTokens()) expect(rec.revokedAt).toBeTypeOf('number');
    });

    it('while the family code is presented again: the refresh fails and no token is accepted', async () => {
      await restartGated();
      const code = await getCode();
      const first = await exchange(code);
      const refresh = post({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token,
        client_id: CLIENT,
      });
      try {
        await within(entered, 5_000, 'the refresh never reached the store step');
        expect((await post(exchangeBody(code))).status).toBe(400);
      } finally {
        release();
        await refresh.catch(() => undefined); // nothing outlives the test
      }
      expect((await refresh).status).toBe(400);
      for (const rec of await stateTokens()) expect(rec.revokedAt).toBeTypeOf('number');
    });
  });

  it('a refresh with an unknown token answers invalid_grant and writes no state file', async () => {
    const statePath = path.join(ctx.root, '_brainstem', 'state.json');
    await exchange(await getCode());
    const realRename = fs.rename.bind(fs);
    let stateWrites = 0;
    const spy = vi.spyOn(fs, 'rename').mockImplementation((async (a: string, b: string) => {
      if (b === statePath) stateWrites++;
      return realRename(a, b);
    }) as never);
    try {
      const res = await post({
        grant_type: 'refresh_token',
        refresh_token: randomToken(),
        client_id: CLIENT,
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    } finally {
      spy.mockRestore();
    }
    expect(stateWrites).toBe(0);
  });

  it('every row of a state file produced by real grants has only the 0.9.0 keys', async () => {
    const first = await exchange(await getCode());
    const second = (await (
      await post({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token,
        client_id: CLIENT,
      })
    ).json()) as Tokens;
    await store.touchToken(sha256hex(second.access_token), now);
    await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: second.access_token }),
    });
    const doc = JSON.parse(
      await fs.readFile(path.join(ctx.root, '_brainstem', 'state.json'), 'utf8'),
    ) as {
      codes: Record<string, object>;
      tokens: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(doc).sort()).toEqual(['clients', 'codes', 'pending', 'tokens', 'version']);
    const codeKeys = [
      'clientId',
      'clientName',
      'codeChallenge',
      'expiresAt',
      'pendingId',
      'redirectUri',
      'resource',
      'scope',
      'usedAt',
    ];
    const rows = Object.values(doc.codes);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(codeKeys);
    const required = [
      'clientId',
      'clientName',
      'expiresAt',
      'familyId',
      'kind',
      'resource',
      'scope',
    ];
    const optional = ['lastUsedAt', 'revokedAt', 'rotatedAt'];
    const tokens = Object.values(doc.tokens);
    expect(tokens).toHaveLength(4);
    for (const row of tokens) {
      const keys = Object.keys(row);
      for (const k of required) expect(keys).toContain(k);
      for (const k of keys) expect([...required, ...optional]).toContain(k);
    }
    // the optional fields each appeared on a real row
    for (const k of optional) expect(tokens.some((r) => k in r)).toBe(true);
  });

  it('two refreshes of one token at once inside the grace window each get a pair', async () => {
    const first = await exchange(await getCode());
    const body = {
      grant_type: 'refresh_token',
      refresh_token: first.refresh_token,
      client_id: CLIENT,
    };
    const [a, b] = await Promise.all([post(body), post(body)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    now += 61_000; // outside the window: reuse
    const late = await post(body);
    expect(late.status).toBe(400);
    expect(await refreshStatus((await a.json()) as Tokens)).toBe(400); // family revoked
  });

  it('an access token presented as refresh_token is refused and ends the session', async () => {
    const first = await exchange(await getCode());
    const res = await post({
      grant_type: 'refresh_token',
      refresh_token: first.access_token,
      client_id: CLIENT,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_grant');
    expect(await refreshStatus(first)).toBe(400);
    expect(await mcpStatus(first.access_token)).toBe(401);
  });
});

describe('POST /oauth/revoke', () => {
  it('revokes the whole family and always answers 200', async () => {
    const t = await exchange(await getCode());
    expect(
      (
        await fetch(`${base}/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: t.access_token }),
        })
      ).status,
    ).toBe(200);
    expect((await store.getToken(sha256hex(t.refresh_token)))?.revokedAt).toBeTypeOf('number');
    expect(
      (
        await fetch(`${base}/oauth/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: 'unknown' }),
        })
      ).status,
    ).toBe(200);
  });

  it('rejects JSON bodies with 415', async () => {
    const res = await fetch(`${base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(415);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_request');
  });
});

// One OAuth bucket for the whole surface, mounted in `mountAuth` at the app root
// ahead of /mcp and /health — an unscoped `app.use(limiter)` would run for every
// request reaching it, including ones no OAuth route matches. These pin the fix:
// the bucket only ever gates /oauth/*, and its own 429 is RFC 6749-shaped, not the
// JSON-RPC one /mcp uses.
describe('OAuth rate limiting', () => {
  it('never rate-limits /health, even past the 30-request oauth bucket', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 40 }, () => fetch(`${base}/health`).then((r) => r.status)),
    );
    expect(statuses.every((s) => s === 200)).toBe(true);
  });

  it('rate-limits /oauth/token past capacity with an RFC 6749-shaped 429', async () => {
    const statuses: number[] = [];
    let limited: Response | undefined;
    for (let i = 0; i < 31; i++) {
      const res = await post({ grant_type: 'client_credentials' });
      statuses.push(res.status);
      if (res.status === 429) limited = res;
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
    expect(statuses.indexOf(429)).toBe(30);
    expect(limited?.headers.get('cache-control')).toBe('no-store');
    expect(limited?.headers.get('pragma')).toBe('no-cache');
    expect(limited?.headers.get('retry-after')).toBe('1');
    const body = (await limited?.json()) as { error: string };
    expect(body.error).toBe('temporarily_unavailable');
  });
});
