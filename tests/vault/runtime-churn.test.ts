// One test across the pieces: a real runtime over a real vault whose files are changed from
// outside the way a person and their tools change them. When the churn is over, the live index
// must equal a fresh build, the live graph must equal a reference rebuild, and the graph must
// have got there incrementally.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FrontmatterIndex } from '../../src/vault/frontmatter-index.ts';
import { VaultGraph } from '../../src/vault/graph.ts';
import { createLocalRuntime } from '../../src/vault/runtime.ts';

let root: string;
let outside: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-churn-')));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-churn-out-')));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

async function put(base: string, rel: string, text: string): Promise<void> {
  const file = path.join(base, ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function waitFor(cond: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the index to settle');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const pairs = (index: FrontmatterIndex): [string, string][] =>
  index
    .all()
    .map((e): [string, string] => [e.path, e.hash])
    .sort((a, b) => a[0].localeCompare(b[0]));

describe('a runtime over a vault that is changed from outside', () => {
  it('ends with an index equal to a fresh build and a graph equal to a reference rebuild', async () => {
    for (let i = 0; i < 30; i += 1) {
      await put(root, `f${i % 3}/n${i}.md`, `# N${i}\n[[n${(i + 1) % 30}]] [[hub]]\n`);
    }
    await put(root, 'hub.md', '# hub\n');

    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0, // only the watcher path is exercised
      watchPollMs: 50, // polling: needs no free OS watches and means the same on every system
    });
    try {
      await runtime.adapter.watchReady?.();
      await waitFor(() => runtime.index.reconciledAt !== null); // the pass after the first scan
      runtime.graph.backlinks('hub.md'); // built once, before the churn
      const rebuildsBefore = runtime.graph.stats().rebuilds;

      // --- the churn, from outside ---
      await fs.rename(path.join(root, 'f0'), path.join(root, 'g0')); // a folder renamed
      await put(root, 'f1/new.md', '[[n3]]');
      await fs.rm(path.join(root, 'f1', 'n1.md')); // a note deleted and created again at once
      await put(root, 'f1/n1.md', 'recreated [[hub]]');
      await fs.rename(path.join(root, 'f2', 'n2.md'), path.join(root, 'f2', 'N2.md')); // case only
      await fs.rm(path.join(root, 'f2', 'n5.md')); // a note replaced by a folder of the same name
      await fs.mkdir(path.join(root, 'f2', 'n5.md'));
      await put(root, 'f2/n5.md/inner.md', '[[hub]]');
      await put(root, 'tmpmove/deep/er/x.md', '[[n7]]'); // a tree created and removed at once
      await put(root, 'tmpmove/y.md', '[[x]]');
      await put(outside, 'tree/a/b/z.md', '[[y]]'); // a tree moved in from outside the vault
      await fs.rename(path.join(outside, 'tree'), path.join(root, 'tree'));
      await fs.rm(path.join(root, 'tmpmove'), { recursive: true });
      await put(root, 'f1/n4.md', 'changed [[N2]]'); // an edit
      // one write the way a tool makes it: through the adapter and the index
      const written = await runtime.adapter.write('f1/tool.md', 'tool [[hub]]', {});
      runtime.index.applyNote(written);

      // --- settle: the live index equals a fresh build (true for good once reached) ---
      let fresh = await FrontmatterIndex.build(runtime.adapter);
      await waitFor(async () => {
        fresh = await FrontmatterIndex.build(runtime.adapter);
        return isDeepStrictEqual(pairs(runtime.index), pairs(fresh));
      });
      expect(pairs(runtime.index)).toEqual(pairs(fresh));

      // --- the live graph equals a reference rebuild ---
      const reference = new VaultGraph(fresh, { incremental: false });
      for (const entry of fresh.all()) {
        expect(runtime.graph.backlinks(entry.path), `backlinks of ${entry.path}`).toEqual(
          reference.backlinks(entry.path),
        );
        expect(runtime.graph.outgoing(entry.path), `links of ${entry.path}`).toEqual(
          reference.outgoing(entry.path),
        );
      }
      // ... and it got there without a rebuild from scratch
      expect(runtime.graph.stats().rebuilds).toBe(rebuildsBefore);

      // one reconcile pass changes nothing
      const pass = await runtime.index.reconcile(runtime.adapter);
      expect([pass.refreshed, pass.removed, pass.added]).toEqual([0, 0, 0]);
    } finally {
      await runtime.close();
    }
  }, 60_000);
});
