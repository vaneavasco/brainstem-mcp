// The instance file is bookkeeping for other local servers on the same vault: a place that
// cannot be written (a locked folder, an antivirus holding the file on Windows) must not stop
// the server from starting, answering, or stopping.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { vaultKey } from '../../src/storage/local-state.ts';
import { removeMachineHomes, testMachineHomeEnv } from '../helpers/state-home.ts';
import { startStdioClient } from '../helpers/stdio-client.ts';

async function until(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('an instance file that cannot be written', () => {
  it('does not stop the server: it starts, answers, warns once, and stops cleanly', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-noinst-')));
    const homes = testMachineHomeEnv();
    await fs.writeFile(path.join(root, 'note.md'), '# Note\n\nAn invented sentence.\n');
    // a FILE where the `instances` folder should be
    const stateDir = path.join(homes.BRAINSTEM_STATE_HOME, vaultKey(root));
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(stateDir, 'instances'), 'in the way');
    let session: Awaited<ReturnType<typeof startStdioClient>> | undefined;
    try {
      session = await startStdioClient({
        clientName: 'no-instance-file-test',
        args: ['--vault', root],
        env: homes,
      });
      const { client, stderr, guard } = session;
      const ping = (await guard(
        client.callTool({ name: 'brainstem_ping', arguments: {} }),
      )) as CallToolResult;
      expect(ping.isError).toBeFalsy();
      const list = (await guard(
        client.callTool({ name: 'vault_list', arguments: {} }),
      )) as CallToolResult;
      expect(list.isError).toBeFalsy();
      expect(JSON.stringify(list.structuredContent)).toContain('note.md');
      await until(() => stderr().includes('stdio server ready'));

      expect(stderr().match(/could not write this server's instance file/g)).toHaveLength(1);
      const warning = stderr()
        .split('\n')
        .find((line) => line.includes("could not write this server's instance file"));
      // a recursive mkdir over a file reports EEXIST (seen on Linux; Node gives the same on
      // Windows and macOS as far as I know, not measured here); ENOTDIR is accepted for a system
      // that reports the file in a folder's place that way
      expect(warning).toMatch(/"errorCode":"(ENOTDIR|EEXIST)"/);
      expect(warning).not.toContain('[REDACTED]');
      expect(warning).not.toContain(homes.BRAINSTEM_STATE_HOME); // the code only, never a path

      await client.close();
      const exit = await session.exited();
      expect(exit).toEqual({ code: 0, signal: null });
      expect(stderr()).toContain('shutting down');
      expect(stderr()).not.toContain('shutdown failed');
    } finally {
      await session?.client.close().catch(() => {});
      await fs.rm(root, { recursive: true, force: true });
      await removeMachineHomes(homes);
    }
  }, 30_000);
});
