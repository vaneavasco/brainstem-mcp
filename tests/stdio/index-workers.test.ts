// The index's worker threads (src/vault/index-pool.ts), end to end over a real stdio child:
// VAULT_INDEX_WORKERS=2 parses the fill on two workers, =0 on the main thread, and the answers are
// the same. Under `npm run test:bundle` the child is bundle/dist/stdio-main.js, so this is also
// what proves the bundle finds its worker file (bundle/dist/index-worker.js) beside it.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/client';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { removeMachineHomes, testMachineHomeEnv } from '../helpers/state-home.ts';
import { startStdioClient } from '../helpers/stdio-client.ts';

interface PingOut {
  index: { building: boolean; notes: number; workers?: { used: number; fellBack: boolean } };
  configWarnings?: string[];
}

function structured<T>(result: CallToolResult): T {
  return result.structuredContent as T;
}

async function seed(root: string): Promise<void> {
  await fs.mkdir(path.join(root, 'projects'));
  for (let i = 0; i < 45; i += 1) {
    await fs.writeFile(
      path.join(root, 'projects', `p${i}.md`),
      `---\nstatus: ${i % 3 === 0 ? 'open' : 'done'}\ntags: [t${i % 4}]\n---\n# Project ${i}\n\nSee [[p${(i + 1) % 45}]].\n`,
    );
  }
  await fs.writeFile(path.join(root, 'notes.md'), '---\n__proto__:\n  x: 1\n---\nbody\n');
}

const cleanupRoots: string[] = [];
const cleanupHomes: ReturnType<typeof testMachineHomeEnv>[] = [];
const cleanupClients: Client[] = [];

afterEach(async () => {
  for (const client of cleanupClients.splice(0)) await client.close().catch(() => {});
  for (const root of cleanupRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
  for (const homes of cleanupHomes.splice(0)) await removeMachineHomes(homes);
});

/** Boots a child with `workers` as VAULT_INDEX_WORKERS, waits for the index, and returns its
 *  ping and the answers of a few index-backed tools. The index cache is off, so the fill is
 *  cold. */
async function boot(root: string, workers: string): Promise<{ ping: PingOut; answers: unknown[] }> {
  const homes = testMachineHomeEnv();
  cleanupHomes.push(homes);
  const { client, guard } = await startStdioClient({
    clientName: 'index-workers-test',
    args: ['--vault', root],
    env: { ...homes, BRAINSTEM_INDEX_CACHE: 'off', VAULT_INDEX_WORKERS: workers },
  });
  cleanupClients.push(client);
  let ping: PingOut;
  for (;;) {
    ping = structured<PingOut>(
      await guard(client.callTool({ name: 'brainstem_ping', arguments: {} })),
    );
    if (!ping.index.building) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  const answers: unknown[] = [];
  for (const [name, args] of [
    ['vault_query', { where: [{ field: 'status', op: 'eq', value: 'open' }] }],
    ['vault_query', { groupBy: 'tags', countOnly: true }],
    ['vault_tags', {}],
    ['vault_links', { path: 'projects/p3.md' }],
  ] as const) {
    const result = await guard(client.callTool({ name, arguments: args }));
    expect(result.isError, name).toBeFalsy();
    answers.push(result.structuredContent);
  }
  return { ping, answers };
}

describe('the index fill on worker threads, over a real stdio child', () => {
  it('VAULT_INDEX_WORKERS=2 answers what =0 answers, and ping says two workers ran', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-index-workers-'));
    cleanupRoots.push(root);
    await seed(root);

    const pooled = await boot(root, '2');
    const inThread = await boot(root, '0');

    expect(pooled.ping.index.workers).toEqual({ used: 2, fellBack: false });
    expect(inThread.ping.index.workers).toBeUndefined();
    expect(pooled.ping.index.notes).toBe(46);
    expect(pooled.answers).toEqual(inThread.answers);
  }, 30_000);

  it('a value it cannot read is the default, said in configWarnings', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-index-workers-bad-'));
    cleanupRoots.push(root);
    await seed(root);

    const { ping } = await boot(root, 'many');
    // the default does not start a pool for a vault this small
    expect(ping.index.workers).toBeUndefined();
    expect(ping.configWarnings?.some((w) => w.startsWith('VAULT_INDEX_WORKERS '))).toBe(true);
  }, 30_000);

  it('a count above the ceiling is lowered, said in configWarnings and not as ignored', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-index-workers-high-'));
    cleanupRoots.push(root);
    await seed(root);

    const { ping } = await boot(root, '40');
    const warning = ping.configWarnings?.find((w) => w.startsWith('VAULT_INDEX_WORKERS '));
    expect(warning).toContain('lowered to 16');
    expect(warning).not.toContain('ignored');
  }, 30_000);
});
