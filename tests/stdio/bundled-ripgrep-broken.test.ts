import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { testMachineHomeEnv } from '../helpers/state-home.ts';
import { startStdioClient } from '../helpers/stdio-client.ts';

// Only meaningful against the BUILT bundle (a copy of its unpacked folder is made below), so it
// runs when `vitest.bundle.config.ts` sets BRAINSTEM_STDIO_ENTRY and is skipped in `npm test`.
const bundleEntry = process.env.BRAINSTEM_STDIO_ENTRY;

describe.skipIf(bundleEntry === undefined)('a bundled ripgrep that cannot run', () => {
  it('leaves the server on a working engine, says why in brainstem_ping', async () => {
    const entry = bundleEntry as string;
    const bundleDir = path.dirname(path.dirname(entry));
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-broken-rg-'));
    const homes = testMachineHomeEnv();
    let client: Client | undefined;
    try {
      const copy = path.join(tmp, 'bundle');
      await fs.cp(bundleDir, copy, {
        recursive: true,
        filter: (src) => path.relative(bundleDir, src).split(path.sep)[0] !== 'vendor',
      });
      const binDir = path.join(copy, 'vendor', 'ripgrep', `${process.platform}-${process.arch}`);
      await fs.mkdir(binDir, { recursive: true });
      const fake = path.join(binDir, process.platform === 'win32' ? 'rg.exe' : 'rg');
      await fs.writeFile(fake, 'not a program\n', { mode: 0o755 });

      const vault = path.join(tmp, 'vault');
      await fs.mkdir(vault);
      await fs.writeFile(path.join(vault, 'note.md'), '# Note\n\nAn invented sentence.\n');

      client = (
        await startStdioClient({
          clientName: 'broken-rg-test',
          entry: path.join(copy, 'dist', 'stdio-main.js'),
          args: ['--vault', vault],
          env: homes,
        })
      ).client;

      const ping = (await client.callTool({
        name: 'brainstem_ping',
        arguments: {},
      })) as CallToolResult;
      const search = (ping.structuredContent as Record<string, unknown>).search as {
        bundledRipgrepError?: unknown;
        ripgrep?: { source?: string };
      };
      expect(typeof search.bundledRipgrepError).toBe('string');
      expect((search.bundledRipgrepError as string).length).toBeGreaterThan(0);
      expect(search.ripgrep?.source).not.toBe('bundled');

      const found = (await client.callTool({
        name: 'vault_search',
        arguments: { query: 'inv[a-z]+ed', regex: true },
      })) as CallToolResult;
      expect(found.isError).not.toBe(true);
      expect(JSON.stringify(found.structuredContent)).toContain('note.md');
    } finally {
      await client?.close();
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.rm(homes.BRAINSTEM_STATE_HOME, { recursive: true, force: true });
      await fs.rm(homes.BRAINSTEM_CACHE_HOME, { recursive: true, force: true });
    }
  }, 30_000);
});
