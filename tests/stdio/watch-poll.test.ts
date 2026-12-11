// The Claude Desktop extension passes its `watch_poll_ms` setting as VAULT_WATCH_POLL_MS, and its
// default is 0: the stdio server must start in OS-events mode for 0, and poll for a number.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { removeMachineHomes, testMachineHomeEnv } from '../helpers/state-home.ts';
import { startStdioClient } from '../helpers/stdio-client.ts';

const cleanupRoots: string[] = [];
const cleanupHomes: ReturnType<typeof testMachineHomeEnv>[] = [];
const cleanupClients: Client[] = [];

afterEach(async () => {
  for (const client of cleanupClients.splice(0)) await client.close().catch(() => {});
  for (const root of cleanupRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  for (const homes of cleanupHomes.splice(0)) await removeMachineHomes(homes);
});

/** The watcher's mode as `brainstem_ping` shows it, once the watcher runs (bounded wait). */
async function watchMode(value: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-stdio-poll-'));
  cleanupRoots.push(root);
  await fs.writeFile(path.join(root, 'a.md'), '# A\n');
  const homes = testMachineHomeEnv();
  cleanupHomes.push(homes);
  const { client, guard } = await startStdioClient({
    clientName: 'watch-poll-test',
    args: ['--vault', root],
    env: { ...homes, VAULT_WATCH_POLL_MS: value },
  });
  cleanupClients.push(client);
  const deadline = Date.now() + 20_000;
  for (;;) {
    const ping = await guard(client.callTool({ name: 'brainstem_ping', arguments: {} }));
    const index = (ping as CallToolResult & { structuredContent: Record<string, unknown> })
      .structuredContent.index as { watch?: { mode: string } };
    if (index.watch) return index.watch.mode;
    if (Date.now() > deadline) throw new Error('the ping never showed a watcher');
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('VAULT_WATCH_POLL_MS on the stdio server', () => {
  it('0, the extension setting default, starts the watcher in OS-events mode', async () => {
    expect(await watchMode('0')).toBe('events');
  });

  it('a number starts it in polling mode', async () => {
    expect(await watchMode('500')).toBe('polling');
  });
});
