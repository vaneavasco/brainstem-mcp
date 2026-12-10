import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { testMachineHomeEnv } from '../helpers/state-home.ts';
import { STDIO_ENTRY } from '../helpers/stdio-entry.ts';

describe('an entry reached through a symlinked folder', () => {
  // Creating a symlink on Windows needs a privilege the CI user may not have; the macOS and
  // Linux runs cover this (macOS's temp folder is itself under a symlink, /var).
  it.skipIf(process.platform === 'win32')(
    'still starts and answers',
    async () => {
      const root = path.resolve(path.dirname(STDIO_ENTRY), '..');
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-symlink-entry-'));
      const homes = testMachineHomeEnv();
      let client: Client | undefined;
      try {
        const link = path.join(tmp, 'link');
        await fs.symlink(root, link, 'dir');
        const vault = path.join(tmp, 'vault');
        await fs.mkdir(vault);
        await fs.writeFile(path.join(vault, 'note.md'), '# Note\n\nAn invented sentence.\n');

        client = new Client(
          { name: 'symlinked-entry-test', version: '0' },
          { versionNegotiation: { mode: 'auto' } },
        );
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [path.join(link, path.relative(root, STDIO_ENTRY)), '--vault', vault],
            env: { ...(process.env as Record<string, string>), ...homes },
            stderr: 'pipe',
          }),
        );
        const ping = (await client.callTool({
          name: 'brainstem_ping',
          arguments: {},
        })) as CallToolResult;
        expect(ping.isError).not.toBe(true);
        expect(ping.structuredContent).toBeDefined();
      } finally {
        await client?.close();
        await fs.rm(tmp, { recursive: true, force: true });
        await fs.rm(homes.BRAINSTEM_STATE_HOME, { recursive: true, force: true });
        await fs.rm(homes.BRAINSTEM_CACHE_HOME, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
