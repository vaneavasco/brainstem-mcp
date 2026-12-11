import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthDeps } from '../src/auth/mount.ts';
import { loadConfig } from '../src/config.ts';
import { createLogger } from '../src/logger.ts';
import { startServer } from '../src/server.ts';
import { createLocalRuntime, type VaultRuntime } from '../src/vault/runtime.ts';
import { createTestAuth } from './helpers/auth.ts';
import { baseEnv } from './helpers/env.ts';

let runtime: VaultRuntime;
let vaultRoot: string;
let auth: AuthDeps;
let issueAccessToken: () => Promise<string>;

beforeEach(async () => {
  vaultRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-server-'));
  runtime = await createLocalRuntime({ vaultPath: vaultRoot, ripgrepPath: null });
  const config = loadConfig(baseEnv());
  ({ auth, issueAccessToken } = await createTestAuth(config, vaultRoot));
});

afterEach(async () => {
  await runtime.close();
  await fs.rm(vaultRoot, { recursive: true, force: true });
});

describe('startServer', () => {
  it('listens with proxy-friendly keep-alive settings and closes cleanly', async () => {
    const config = loadConfig(baseEnv());
    const running = await startServer(config, createLogger('fatal'), async () => runtime, auth, 0);
    try {
      const { port } = running.httpServer.address() as AddressInfo;
      expect(port).toBeGreaterThan(0);
      expect(running.httpServer.keepAliveTimeout).toBe(95_000);
      expect(running.httpServer.headersTimeout).toBeGreaterThan(95_000);
      // Node's own default: five minutes to RECEIVE a whole request, never below headersTimeout.
      expect(running.httpServer.requestTimeout).toBe(300_000);
      expect(running.httpServer.requestTimeout).toBeGreaterThanOrEqual(
        running.httpServer.headersTimeout,
      );
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
    } finally {
      await running.close();
    }
    expect(running.httpServer.listening).toBe(false);
  });

  it('closes promptly even when an idle keep-alive connection is open', async () => {
    const config = loadConfig(baseEnv());
    const running = await startServer(config, createLogger('fatal'), async () => runtime, auth, 0);
    const { port } = running.httpServer.address() as AddressInfo;
    const agent = new http.Agent({ keepAlive: true });
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/health', agent }, (res) => {
        res.resume();
        res.on('end', resolve);
      });
      req.on('error', reject);
      req.end();
    });
    const closed = await Promise.race([
      running.close().then(() => 'closed' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 3_000)),
    ]);
    agent.destroy();
    expect(closed).toBe('closed');
    expect(running.httpServer.listening).toBe(false);
  });

  it('aborts a still-open exchange after the drain window', async () => {
    const config = loadConfig(baseEnv());
    const running = await startServer(config, createLogger('fatal'), async () => runtime, auth, 0, {
      drainMs: 300,
    });
    const { port } = running.httpServer.address() as AddressInfo;

    const socket = net.connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    let socketClosed = false;
    let socketErrored: unknown;
    const socketClosedPromise = new Promise<void>((resolve) => {
      socket.once('close', () => {
        socketClosed = true;
        resolve();
      });
    });
    socket.on('error', (e) => {
      socketErrored = e;
    });
    // Start a request but never finish the body: a permanently in-flight exchange. Waiting for
    // the write's own callback (the OS accepted it into its send buffer) is not enough on its
    // own to prove the SERVER has registered the connection — poll getConnections() below for
    // that, so the drain window is timed from a state the server itself agrees is "one
    // connection open", not from whatever the client believes happened.
    await new Promise<void>((resolve, reject) =>
      socket.write(
        'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"jsonrpc"',
        (error) => (error ? reject(error) : resolve()),
      ),
    );
    const getConnections = promisify(running.httpServer.getConnections.bind(running.httpServer));
    const registeredDeadline = Date.now() + 2_000;
    let registered = await getConnections();
    while (registered < 1 && Date.now() < registeredDeadline) {
      await new Promise((r) => setTimeout(r, 5));
      registered = await getConnections();
    }

    const start = performance.now();
    const closed = await Promise.race([
      running.close().then(() => 'closed' as const),
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5_000)),
    ]);
    const elapsed = performance.now() - start;
    // The FIN triggered by closeAllConnections() reaches the client socket asynchronously
    // (a loopback round trip after the server side has already resolved close()).
    await Promise.race([socketClosedPromise, new Promise((resolve) => setTimeout(resolve, 1_000))]);

    // Evidence for whichever way this goes: how many connections the server itself counted right
    // before close(), and whether the client socket ever errored on its own.
    const diagnostics = `registeredConnections=${registered} socketErrored=${String(socketErrored)}`;
    expect(closed, diagnostics).toBe('closed');
    expect(socketClosed, diagnostics).toBe(true);
    expect(running.httpServer.listening, diagnostics).toBe(false);
    expect(elapsed, diagnostics).toBeGreaterThanOrEqual(250);

    socket.destroy();
  });
  it('ends a request that is received too slowly, but not a response that stays open', async () => {
    const config = loadConfig(baseEnv());
    const running = await startServer(config, createLogger('fatal'), async () => runtime, auth, 0, {
      requestTimeoutMs: 1_000,
      connectionsCheckingIntervalMs: 200,
    });
    const sockets: net.Socket[] = [];
    try {
      const token = await issueAccessToken();
      const { port } = running.httpServer.address() as AddressInfo;
      const open = async (): Promise<net.Socket> => {
        const s = net.connect({ host: '127.0.0.1', port });
        sockets.push(s);
        await new Promise<void>((resolve, reject) => {
          s.once('connect', () => resolve());
          s.once('error', reject);
        });
        return s;
      };

      // A long-lived response: an authenticated subscriptions/listen stream, fully received and
      // never finished. Requires the request-timeout check to leave a completed request alone.
      const listen = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw', version: '0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
          notifications: { toolsListChanged: true },
        },
      });
      const held = await open();
      let heldClosed = false;
      let heldHead = '';
      held.once('close', () => {
        heldClosed = true;
      });
      held.on('error', () => {});
      held.on('data', (chunk) => {
        heldHead += chunk.toString('utf8');
      });
      held.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMcp-Protocol-Version: 2026-07-28\r\nMcp-Method: subscriptions/listen\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${Buffer.byteLength(listen)}\r\n\r\n${listen}`,
      );
      // Announce a body and stop: the request is never fully received.
      const slow = await open();
      let slowClosed = false;
      const slowClosedPromise = new Promise<void>((resolve) =>
        slow.once('close', () => {
          slowClosed = true;
          resolve();
        }),
      );
      let slowHead = '';
      slow.on('data', (c) => {
        slowHead += c.toString('utf8');
      });
      slow.on('error', () => {});
      await new Promise<void>((resolve, reject) =>
        slow.write(
          'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"jsonrpc"',
          (error) => (error ? reject(error) : resolve()),
        ),
      );
      const started = performance.now();
      await Promise.race([slowClosedPromise, new Promise((r) => setTimeout(r, 5_000))]);
      const elapsed = performance.now() - started;
      expect(slowClosed, `elapsed=${elapsed} ${slowHead.slice(0, 80)}`).toBe(true);
      expect(elapsed).toBeLessThan(5_000);
      // The stream outlives the request timeout (1 s): it is a response, not a request.
      await new Promise((r) => setTimeout(r, Math.max(0, 2_500 - elapsed)));
      expect(heldHead, 'the stream answered').toContain('text/event-stream');
      expect(heldClosed, 'the open stream was cut').toBe(false);
    } finally {
      for (const s of sockets) s.destroy();
      await running.close();
    }
  });
});
