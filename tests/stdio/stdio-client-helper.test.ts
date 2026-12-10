import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { removeMachineHomes, testMachineHomeEnv } from '../helpers/state-home.ts';
import { startStdioClient } from '../helpers/stdio-client.ts';

describe('startStdioClient', () => {
  it('a child that exits at start: the error carries its stderr and the original as cause', async () => {
    const missing = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-helper-')),
      'no-such-vault',
    );
    const homes = testMachineHomeEnv();
    let thrown: unknown;
    try {
      await startStdioClient({ args: ['--vault', missing], env: homes });
    } catch (error) {
      thrown = error;
    } finally {
      await fs.rm(path.dirname(missing), { recursive: true, force: true });
      await removeMachineHomes(homes);
    }
    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error;
    expect(error.message).toContain('Unusable vault folder');
    expect(error.cause).toBeInstanceOf(Error);
  }, 20_000);
});
