// Folders that hold a watched sub-folder, moved, deleted and renamed while the server watches the
// vault with OS events (the adapter's default, and the Claude Desktop extension's). On Windows the
// watcher holds one OS watch, on the vault folder, so no handle below it blocks the rename of a
// folder; before, it held one on every folder and such a rename was refused (EPERM). These run on
// every system: the tool, or the other program, must succeed, and the index must follow through
// events alone (the timed reconcile is off, and `reconciledAt` must not move).
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type TestContext } from 'vitest';
import { proveWatching, renameFolder, skipWithoutFreeWatches } from '../helpers/watch-ready.ts';
import { type Harness, startHarness, text } from './harness.ts';

let root: string;
let h: Harness | null = null;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-nested-')));
  await put('outer/inner/deep.md', '# Deep\n');
  await put('outer/top.md', '# Top\n');
  await put('hub.md', 'See [[outer/inner/deep]].\n');
});

afterEach(async () => {
  // The harness removes the vault it was given when it closes.
  if (h) await h.close();
  else await fs.rm(root, { recursive: true, force: true });
  h = null;
});

async function put(rel: string, content: string): Promise<void> {
  const file = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The harness on `root`, watching with OS events, its timed reconcile off; resolves once the
 *  watcher is proven to deliver events and the first pass is done. */
async function start(ctx: TestContext): Promise<Harness> {
  const harness = await startHarness(undefined, null, root, { reconcileMs: 0 });
  h = harness;
  await harness.runtime.adapter.watchReady?.();
  skipWithoutFreeWatches(ctx, harness.runtime.adapter.watchStats?.());
  await proveWatching({
    write: (name) => fs.writeFile(path.join(root, name), '# canary\n'),
    seen: (name) => harness.runtime.index.get(name) !== undefined,
    stats: () => harness.runtime.adapter.watchStats?.(),
    probeMs: 250,
    totalMs: 10_000,
  });
  await waitFor(() => harness.runtime.index.reconciledAt !== null, 'the first pass');
  return harness;
}

const failed = (harness: Harness): number | undefined =>
  harness.runtime.adapter.watchStats?.()?.failed;

/** Waits until the watcher reports no failed folder, after the test made a folder it needs
 *  watched. When some are still failed at the end, the test skips itself as
 *  `skipWithoutFreeWatches` says (most often no free OS watches for the new folders); with `CI`
 *  set it fails. */
async function noFailedFolder(ctx: TestContext, harness: Harness, what: string): Promise<void> {
  try {
    await waitFor(() => failed(harness) === 0, what, 10_000);
  } catch (error) {
    skipWithoutFreeWatches(ctx, harness.runtime.adapter.watchStats?.());
    throw error;
  }
}
const under = (harness: Harness, prefix: string): string[] =>
  harness.runtime.index
    .all()
    .map((e) => e.path)
    .filter((p) => p.startsWith(prefix));

// Each test's waits are bounded (proving the watcher: 10 s; no failed folder: 10 s; each other
// condition: 20 s).
describe('a folder holding a watched sub-folder, while the watcher runs (events mode)', () => {
  it('vault_move moves it, rewrites the link, and the moved note is then followed through events', {
    timeout: 60_000,
  }, async (ctx) => {
    const harness = await start(ctx);
    const mv = await harness.call('vault_move', { from: 'outer', to: 'renamed' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as {
      failed: unknown[];
      linksUpdated: { path: string; count: number }[];
    };
    expect(body.failed).toEqual([]);
    expect(body.linksUpdated).toEqual([{ path: 'hub.md', count: 1 }]);
    expect(text(await harness.call('vault_read', { path: 'hub.md' }))).toBe(
      'See [[renamed/inner/deep]].\n',
    );
    await waitFor(
      () => under(harness, 'outer/').length === 0,
      'the old folder gone from the index',
    );
    await noFailedFolder(ctx, harness, 'the moved folders watched');
    expect(under(harness, 'renamed/').sort()).toEqual(['renamed/inner/deep.md', 'renamed/top.md']);
    // The moved sub-folder is watched: a new file in it is seen (retried until its watch is open).
    await proveWatching({
      write: (name) => fs.writeFile(path.join(root, 'renamed', 'inner', name), '# canary\n'),
      seen: (name) => harness.runtime.index.get(`renamed/inner/${name}`) !== undefined,
      stats: () => harness.runtime.adapter.watchStats?.(),
      probeMs: 250,
      totalMs: 10_000,
    });
    const reconciledAt = harness.runtime.index.reconciledAt;
    const before = harness.runtime.index.get('renamed/inner/deep.md')?.hash;
    await fs.writeFile(path.join(root, 'renamed', 'inner', 'deep.md'), '# Deep\nedited\n');
    await waitFor(
      () => harness.runtime.index.get('renamed/inner/deep.md')?.hash !== before,
      'the edit to the moved note',
    );
    expect(harness.runtime.index.reconciledAt, 'seen through events, not a reconcile').toBe(
      reconciledAt,
    );
    expect(failed(harness)).toBe(0);
  });

  it('vault_delete moves it to the trash, and the index holds none of its notes', {
    timeout: 60_000,
  }, async (ctx) => {
    const harness = await start(ctx);
    const del = await harness.call('vault_delete', { path: 'outer', confirm: true });
    expect(del.isError, text(del)).toBeFalsy();
    expect(del.structuredContent).toMatchObject({ trashed: true });
    await waitFor(
      () => under(harness, 'outer/').length === 0 && failed(harness) === 0,
      'the folder gone from the index and no failed folder',
    );
    await expect(fs.lstat(path.join(root, 'outer'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it("another program's rename succeeds, and the index follows through events", {
    timeout: 60_000,
  }, async (ctx) => {
    const harness = await start(ctx);
    const reconciledAt = harness.runtime.index.reconciledAt;
    await renameFolder(path.join(root, 'outer'), path.join(root, 'elsewhere'));
    await waitFor(
      () =>
        under(harness, 'outer/').length === 0 &&
        harness.runtime.index.get('elsewhere/inner/deep.md') !== undefined &&
        harness.runtime.index.get('elsewhere/top.md') !== undefined,
      'the index to follow the rename',
    );
    // Before the reconcile check: a folder that could not be watched is reported, and a report
    // starts a reconcile.
    await noFailedFolder(ctx, harness, 'the renamed folders watched');
    expect(harness.runtime.index.reconciledAt, 'followed through events, not a reconcile').toBe(
      reconciledAt,
    );
  });
});
