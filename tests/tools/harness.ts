import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createLogger } from '../../src/logger.ts';
import type { RipgrepProbe } from '../../src/storage/ripgrep-locate.ts';
import {
  createLocalRuntime,
  type LocalRuntimeOptions,
  type VaultRuntime,
} from '../../src/vault/runtime.ts';
import { createTestAuth } from '../helpers/auth.ts';
import { baseEnv } from '../helpers/env.ts';

export interface Harness {
  client: Client;
  runtime: VaultRuntime;
  root: string;
  auth: Awaited<ReturnType<typeof createTestAuth>>;
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

export async function startHarness(
  overrides?: LocalRuntimeOptions['settings'],
  ripgrepPath: string | null = null,
  /** A vault seeded beforehand (the scale run); `close()` removes it like a fresh one. */
  existingRoot?: string,
  /** Extra `createLocalRuntime` options (e.g. `deferIndex`, `createAdapter`, `indexWaitMs`) —
   *  spread in after the harness's own defaults, so a test can override any of them too. */
  runtimeOptions?: Partial<LocalRuntimeOptions>,
  /** VAULT_READ_ONLY=true for this instance — only tools annotated `readOnlyHint: true` are
   *  registered. Defaults to false. */
  readOnly = false,
  /** What the entry point would have probed (`brainstem_ping`'s `search.ripgrep`). */
  opts?: { ripgrep?: RipgrepProbe },
): Promise<Harness> {
  const root = existingRoot ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-tools-')));
  const runtime = await createLocalRuntime({
    vaultPath: root,
    ripgrepPath,
    settings: overrides,
    stateDir: path.join(root, '_brainstem'),
    ...runtimeOptions,
  });
  const config = loadConfig(baseEnv(readOnly ? { VAULT_READ_ONLY: 'true' } : {}));
  const t = await createTestAuth(config, root);
  const token = await t.issueAccessToken();
  const { app } = createApp(config, createLogger('fatal'), async () => runtime, t.auth, {
    ripgrep: opts?.ripgrep,
  });
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  const client = new Client(
    { name: 'harness', version: '0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      authProvider: { token: async () => token },
    }),
  );
  return {
    client,
    runtime,
    root,
    auth: t,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
    async close() {
      await client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      await runtime.close();
      // Bearer verification stamps lastUsedAt fire-and-forget (verifier.ts), so a
      // background write to _brainstem/state.json can still be in flight here;
      // retry on ENOTEMPTY instead of racing it.
      await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    },
  };
}

export function text(result: CallToolResult): string {
  const first = result.content[0];
  return first && first.type === 'text' ? first.text : '';
}

/** The hits of a `vault_search` result as one flat list, in the order the grouped `files` carry
 *  them (the result itself has no flat list: every hit travels once). */
export function flatHits(result: CallToolResult): { path: string; line: number; text: string }[] {
  const files =
    (
      result.structuredContent as {
        files?: { path: string; matches: { line: number; text: string }[] }[];
      }
    ).files ?? [];
  return files.flatMap((f) => f.matches.map((m) => ({ path: f.path, line: m.line, text: m.text })));
}
