import { promises as fs } from 'node:fs';
import type { TestContext } from 'vitest';

/**
 * Proves a watcher delivers events: write a freshly named canary until `seen` reports it (a file
 * created before a watcher's first scan ends counts as already there and raises no event). The
 * failure carries `stats()` (the adapter's watchStats), so a machine without free OS watches says
 * `failed: 1` instead of looking like a logic bug.
 */
export async function proveWatching(opts: {
  write: (name: string) => Promise<unknown>;
  seen: (name: string) => boolean;
  stats: () => unknown;
  ext?: string;
  probeMs?: number;
  totalMs?: number;
}): Promise<void> {
  const { write, seen, stats, ext = '.md', probeMs = 500, totalMs = 5_000 } = opts;
  const deadline = Date.now() + totalMs;
  for (let i = 0; Date.now() < deadline; i += 1) {
    const name = `canary-${i}${ext}`;
    await write(name);
    const probeEnd = Date.now() + probeMs;
    while (Date.now() < probeEnd && !seen(name)) await new Promise((r) => setTimeout(r, 25));
    if (seen(name)) return;
  }
  throw new Error(`the watcher never reported a new file; watchStats ${JSON.stringify(stats())}`);
}

/**
 * Skips the running test when its own watcher reports folders it could not watch or confirm
 * (`failed` above 0): a test that needs real `fs.watch` events can only fail then (most often
 * the machine has no free OS watches), which says nothing about the code. Call it once the
 * watcher is ready, and again after the test creates a folder it needs watched. With `CI` set it
 * runs, and fails as before: a CI runner has watches to spare, so a failure there is real.
 */
export function skipWithoutFreeWatches(
  ctx: TestContext,
  stats: { failed: number } | null | undefined,
): void {
  if (process.env.CI) return;
  if (stats && stats.failed > 0) {
    ctx.skip(
      `its watcher reports ${stats.failed} folder(s) it could not watch or confirm: watchStats ${JSON.stringify(stats)}`,
    );
  }
}

/**
 * A folder rename made by a test (another program, for the server), retried a few times: on
 * Windows a handle another program holds open for an instant (a virus scan) makes it fail with
 * EPERM, EBUSY or EACCES for a moment. A few tries within a fraction of a second cannot outlast
 * a handle that stays open, such as a watch on a folder below the renamed one (CI at 9e1e8c3,
 * before the watcher shared one OS watch on Windows), so such a refusal still fails the test.
 */
export async function renameFolder(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}
