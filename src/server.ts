import http from 'node:http';
import { type AppExtras, createApp } from './app.ts';
import type { AuthDeps } from './auth/mount.ts';
import type { Config } from './config.ts';
import type { Logger } from './logger.ts';
import { HTTP_DRAIN_MS } from './storage/limits.ts';
import type { RuntimeResolver } from './vault/runtime.ts';

export interface RunningServer {
  httpServer: http.Server;
  close(): Promise<void>;
}

export async function startServer(
  config: Config,
  logger: Logger,
  resolveRuntime: RuntimeResolver,
  auth: AuthDeps,
  listenPort: number = config.port,
  opts: {
    drainMs?: number;
    extras?: AppExtras;
    /** Time allowed to RECEIVE a whole request (Node's default: 5 minutes). */
    requestTimeoutMs?: number;
    /** How often Node checks for timed-out requests (Node's default: 30 s); tests shorten it. */
    connectionsCheckingIntervalMs?: number;
  } = {},
): Promise<RunningServer> {
  const drainMs = opts.drainMs ?? HTTP_DRAIN_MS;
  const { app, handler } = createApp(config, logger, resolveRuntime, auth, opts.extras);
  const httpServer = http.createServer(
    opts.connectionsCheckingIntervalMs === undefined
      ? {}
      : { connectionsCheckingInterval: opts.connectionsCheckingIntervalMs },
    app,
  );

  // Reverse proxies (cloudflared) keep idle connections for ~90 s; a shorter server-side timeout drops them mid-request.
  httpServer.keepAliveTimeout = 95_000;
  // requestTimeout bounds the time to RECEIVE a whole request (headers and body), which is what
  // stops a client that sends one very slowly. A response that stays open (an SSE stream such as
  // subscriptions/listen) is not a request being received, so this does not cut it. It must not
  // be lower than headersTimeout.
  const requestTimeoutMs = opts.requestTimeoutMs ?? 300_000;
  httpServer.requestTimeout = requestTimeoutMs;
  // Node enforces neither limit once headersTimeout exceeds requestTimeout, so a shortened
  // requestTimeout (tests) pulls headersTimeout down with it; the default stays at 100 s.
  httpServer.headersTimeout = Math.min(100_000, requestTimeoutMs);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(listenPort, '0.0.0.0', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });
  logger.info({ port: listenPort, publicUrl: config.publicUrl.href }, 'brainstem-mcp listening');

  httpServer.on('error', (error) => logger.error({ err: error }, 'http server error'));

  return {
    httpServer,
    async close() {
      // 1. Stop accepting; Node marks new responses `Connection: close` and closes idle sockets.
      const closing = new Promise<void>((resolve, reject) =>
        httpServer.close((error) => (error ? reject(error) : resolve())),
      );
      httpServer.closeIdleConnections(); // belt-and-braces for Node < 19; close() already does this
      // 2. Give in-flight exchanges up to drainMs to finish on their own.
      const drained = await Promise.race([
        closing.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), drainMs).unref()),
      ]);
      // 3. Abort what is still running (long-lived SSE streams) and force remaining sockets shut.
      await handler.close();
      if (!drained) httpServer.closeAllConnections();
      await closing;
    },
  };
}
