import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { createLogger } from '../src/logger.ts';
import { LocalFSAdapter } from '../src/storage/local-fs.ts';
import { createLocalRuntime, type VaultRuntime } from '../src/vault/runtime.ts';
import { createTestAuth } from './helpers/auth.ts';
import { baseEnv } from './helpers/env.ts';

const config = loadConfig(baseEnv());
const logger = createLogger('fatal');

let server: Server;
let baseUrl: string;
let port: number;
let runtime: VaultRuntime;
let vaultRoot: string;
let token: string;
// Shared across the whole file (including the "legacy mode reject" describe
// below): a second FileTokenStore instance pointed at the same state file
// would write to it concurrently and uncoordinated, racing the atomic
// tmp-file rename (see file-store.ts) — reuse this one store instead.
let auth: Awaited<ReturnType<typeof createTestAuth>>;

beforeAll(async () => {
  vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-app-'));
  runtime = await createLocalRuntime({
    vaultPath: vaultRoot,
    ripgrepPath: null,
    // The runtime runs one pass once the watcher's first scan is done, which would set
    // `reconciledAt` at a moment these tests do not control; they check it is null until their
    // own reconcile. A watcher that never reports ready keeps that pass from ever starting.
    createAdapter: async (...args) => {
      const adapter = await LocalFSAdapter.create(...args);
      // a stub watcher too: a machine without free OS watches reports an error, and the
      // runtime answers every watcher error with a pass
      adapter.watch = () => () => {};
      adapter.watchReady = () => new Promise<void>(() => {});
      return adapter;
    },
  });
  auth = await createTestAuth(config, vaultRoot);
  token = await auth.issueAccessToken();
  const { app } = createApp(config, logger, async () => runtime, auth.auth, {
    instructions: async () => 'TEST INSTRUCTIONS: projects live in 10-projects/',
  });
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  ({ port } = server.address() as AddressInfo);
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  await runtime.close();
  // Bearer verification stamps lastUsedAt fire-and-forget (verifier.ts), so a
  // background write to _brainstem/state.json can still be in flight here;
  // retry on ENOTEMPTY instead of racing it.
  await fs.rm(vaultRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe('GET /health', () => {
  it('shows a non-null reconciledAt soon after boot: the pass that follows the watcher first scan', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-app-pass-'));
    // polling mode: the watcher needs no OS watches, so a machine without free ones is no excuse
    const live = await createLocalRuntime({ vaultPath: root, ripgrepPath: null, watchPollMs: 50 });
    const { app } = createApp(config, logger, async () => live, auth.auth, {
      reconciledAt: () => live.index.reconciledAt,
    });
    const srv = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`;
      let reconciledAt: unknown = null;
      for (let i = 0; i < 200 && reconciledAt === null; i += 1) {
        const body = (await (await fetch(url)).json()) as { vault: { reconciledAt: unknown } };
        reconciledAt = body.vault.reconciledAt;
        if (reconciledAt === null) await new Promise((r) => setTimeout(r, 25));
      }
      expect(typeof reconciledAt).toBe('string');
    } finally {
      await new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
      await live.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports ok with server identity and no secrets', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'ok',
      name: 'brainstem-mcp',
      publicUrl: 'https://brainstem.example.com/',
      mcpUrl: 'https://brainstem.example.com/mcp',
      tunnelMode: 'none',
      vault: {
        notes: 0,
        reconciledAt: null,
        indexOverBudget: false,
        readOnly: false,
        indexCache: 'off', // no index cache wired: the public answer says only that
      },
    });
    expect(typeof body.version).toBe('string');
  });
});

describe('/mcp with a 2026-07-28 (modern) client', () => {
  it('lists brainstem_ping with annotations and calls it', async () => {
    const client = new Client(
      { name: 'test-modern', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        authProvider: { token: async () => token },
      }),
    );
    try {
      const { tools } = await client.listTools();
      const ping = tools.find((t) => t.name === 'brainstem_ping');
      expect(ping).toBeDefined();
      expect(ping?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      const result = await client.callTool({ name: 'brainstem_ping', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        server: 'brainstem-mcp',
        era: 'modern',
        readOnly: false,
      });
      const body = result.structuredContent as {
        index: {
          notes: number;
          builtAt: string;
          reconciledAt: string | null;
          bytes: number;
          budgetBytes: number;
          overBudget: boolean;
        };
      };
      expect(body.index.notes).toBe(runtime.index.size());
      // the size of the index beside its budget: an owner can see a vault outgrow it
      expect(body.index.bytes).toBe(runtime.index.byteSize());
      expect(body.index.budgetBytes).toBe(runtime.index.budgetBytes);
      expect(body.index.overBudget).toBe(false);
      expect(() => new Date(body.index.builtAt).toISOString()).not.toThrow();
      // null only because the stub watcher above holds back the pass that follows the watcher's
      // first scan; a real server shows a date soon after boot (see the polling test above)
      expect(body.index.reconciledAt).toBeNull();
    } finally {
      await client.close();
    }
  });

  it('reports a non-null index.reconciledAt after a reconcile has run', async () => {
    await runtime.index.reconcile(runtime.adapter);
    const client = new Client(
      { name: 'test-reconciled', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        authProvider: { token: async () => token },
      }),
    );
    try {
      const result = await client.callTool({ name: 'brainstem_ping', arguments: {} });
      const body = result.structuredContent as { index: { reconciledAt: string | null } };
      expect(body.index.reconciledAt).not.toBeNull();
    } finally {
      await client.close();
    }
  });

  it('does not promise list-changed notifications it has no channel to send', async () => {
    // A server built per request has nowhere to push `notifications/tools/list_changed` from. A
    // client that believes the promise has no reason to ask for the list again: after a release
    // that added tool arguments, a connector kept serving the previous list for hours.
    const client = new Client(
      { name: 'test-capabilities', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        authProvider: { token: async () => token },
      }),
    );
    try {
      expect(client.getServerCapabilities()?.tools?.listChanged ?? false).toBe(false);
      expect(client.getServerCapabilities()?.tools).toBeDefined();
    } finally {
      await client.close();
    }
  });

  it('advertises tools/list cache hints (ttlMs 5 min, public) on a raw modern request', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { ttlMs?: number; cacheScope?: string } };
    // five minutes: long enough to spare a client the list on every turn, short enough that a
    // release reaches it the same morning
    expect(body.result.ttlMs).toBe(300_000);
    expect(body.result.cacheScope).toBe('public');
  });

  it('rejects a modern request whose Mcp-Method header disagrees with the body', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'prompts/list',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32020);
  });
});

describe('/mcp with a 2025-era (legacy) client', () => {
  it('completes the initialize handshake statelessly and calls the tool', async () => {
    const client = new Client({ name: 'test-legacy', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        authProvider: { token: async () => token },
      }),
    );
    try {
      // The initialize result carries whatever the provider returned for this
      // connection — the owner's vault conventions reach the model this way.
      expect(client.getInstructions()).toBe('TEST INSTRUCTIONS: projects live in 10-projects/');
      // Some clients never show the model the initialize `instructions`: the same text is a tool.
      const guide = await client.callTool({ name: 'brainstem_guide', arguments: {} });
      expect(guide.content).toEqual([
        { type: 'text', text: 'TEST INSTRUCTIONS: projects live in 10-projects/' },
      ]);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('brainstem_ping');
      const result = await client.callTool({ name: 'brainstem_ping', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ era: 'legacy' });
    } finally {
      await client.close();
    }
  });

  it('answers legacy GET (standalone SSE) and DELETE with 401 when there is no token', async () => {
    // Bearer auth now gates every method on /mcp, so an unauthenticated legacy
    // probe never reaches the transport's own standalone-SSE/DELETE handling.
    const get = await fetch(`${baseUrl}/mcp`, { headers: { accept: 'text/event-stream' } });
    expect(get.status).toBe(401);
    const del = await fetch(`${baseUrl}/mcp`, { method: 'DELETE' });
    expect(del.status).toBe(401);
  });

  it('answers legacy GET (standalone SSE) and DELETE with 405 once authenticated', async () => {
    // With a valid bearer, the request reaches the transport itself, which
    // still rejects a standalone GET/DELETE as legacy-unsupported (405) —
    // this is the behavior the pre-auth test above used to cover.
    const get = await fetch(`${baseUrl}/mcp`, {
      headers: { accept: 'text/event-stream', authorization: `Bearer ${token}` },
    });
    expect(get.status).toBe(405);
    const del = await fetch(`${baseUrl}/mcp`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(del.status).toBe(405);
  });
});

describe('error shaping', () => {
  it('returns a JSON-RPC parse error for malformed JSON, never the Express HTML/stack page', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const text = await res.text();
    expect(text).not.toContain('node_modules');
    expect(text).not.toContain('SyntaxError');
    const body = JSON.parse(text) as { error: { code: number } };
    expect(body.error.code).toBe(-32700);
  });

  it('returns a JSON-RPC error for an oversized body instead of the Express HTML page', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) }),
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32600);
  });

  it('returns a JSON 404 for unknown routes', async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: number } };
    expect(body.error.code).toBe(-32601);
  });
});

describe('transport hardening', () => {
  it('rejects a browser Origin that is not allowed with 403', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        origin: 'https://evil.example',
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/list',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(403);
  });

  it('rejects an unexpected Host header with 403', async () => {
    // Node's built-in fetch (undici) silently drops/overrides a custom `host`
    // header, so this exercises the real HTTP wire via node:http instead.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/health', headers: { Host: 'attacker.example' } },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });
});

describe('legacy mode reject', () => {
  const rejectConfig = loadConfig(baseEnv({ MCP_LEGACY_MODE: 'reject' }));

  let rejectServer: Server;
  let rejectBaseUrl: string;
  let rejectToken: string;

  beforeAll(async () => {
    // Reuse the outer `auth` (same store instance, same underlying state
    // file) rather than opening a second FileTokenStore against it — see the
    // comment on the module-level `auth` declaration above.
    rejectToken = await auth.issueAccessToken();
    const { app } = createApp(rejectConfig, logger, async () => runtime, auth.auth);
    rejectServer = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port: rejectPort } = rejectServer.address() as AddressInfo;
    rejectBaseUrl = `http://127.0.0.1:${rejectPort}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      rejectServer.close((e) => (e ? reject(e) : resolve())),
    );
  });

  it('still serves a modern client', async () => {
    const client = new Client(
      { name: 'test-modern-reject', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${rejectBaseUrl}/mcp`), {
        authProvider: { token: async () => rejectToken },
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain('brainstem_ping');
    } finally {
      await client.close();
    }
  });

  it('rejects a legacy (default) client', async () => {
    const client = new Client({ name: 'test-legacy-reject', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${rejectBaseUrl}/mcp`), {
      authProvider: { token: async () => rejectToken },
    });
    await expect(client.connect(transport)).rejects.toThrow();
  });
});
