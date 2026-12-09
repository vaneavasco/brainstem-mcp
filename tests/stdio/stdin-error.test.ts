// A read error on stdin (ECONNRESET: how a Windows pipe reports that the client is gone) must end
// the server in order, as any other sign of a dead client does, not crash it with an unhandled
// 'error' event (exit 1, no drain, a stale instance file left behind).
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeMachineHomes, testMachineHomeEnv } from '../helpers/state-home.ts';
import { STDIO_ENTRY as STDIO_MAIN } from '../helpers/stdio-entry.ts';

const PRELOAD = pathToFileURL(
  path.resolve(import.meta.dirname, 'helpers', 'destroy-stdin-preload.mjs'),
).href;

const roots: string[] = [];
const machineHomes: ReturnType<typeof testMachineHomeEnv>[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  for (const homes of machineHomes.splice(0)) await removeMachineHomes(homes);
});

async function instanceFiles(stateHome: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (path.basename(dir) === 'instances' && e.name.endsWith('.json')) found.push(full);
    }
  };
  await walk(stateHome);
  return found;
}

describe('a stdin read error', () => {
  it('ends the server in order: exit 0, a transport-error log line, no leftover instance file', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-stdin-error-'));
    roots.push(root);
    const homes = testMachineHomeEnv();
    machineHomes.push(homes);
    const child = spawn(process.execPath, ['--import', PRELOAD, STDIO_MAIN, '--vault', root], {
      stdio: ['pipe', 'pipe', 'pipe'], // stdin stays open: only the injected error ends it
      env: { ...process.env, ...homes },
    });
    let err = '';
    child.stderr?.on('data', (d: Buffer) => {
      err += d.toString();
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on('close', (code, signal) => resolve({ code, signal })),
    );
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    try {
      expect(await exited).toEqual({ code: 0, signal: null });
    } finally {
      clearTimeout(timer);
    }
    expect(err).toContain('stdio transport error');
    expect(await instanceFiles(homes.BRAINSTEM_STATE_HOME)).toEqual([]);
  }, 30_000);
});
