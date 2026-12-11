import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FrontmatterIndex } from '../../src/vault/frontmatter-index.ts';
import { type Harness, startHarness, text } from './harness.ts';

/**
 * A single-file move that changes what the file is (a note becomes an attachment, an attachment
 * becomes a note) must leave the index as a fresh build of the same vault holds it, for both
 * paths: no note entry at a path that is not Markdown, no attachment entry at a Markdown path,
 * nothing left at the old path.
 */

let h: Harness;

beforeEach(async () => {
  h = await startHarness();
});

afterEach(async () => {
  await h.close();
});

/** What the index holds now against what a fresh build of the vault holds. */
async function expectLikeFreshBuild(): Promise<void> {
  const fresh = await FrontmatterIndex.build(h.runtime.adapter);
  const live = h.runtime.index;
  expect(live.all().map((e) => e.path)).toEqual(fresh.all().map((e) => e.path));
  expect(live.all()).toEqual(fresh.all());
  expect([...live.assets()].sort()).toEqual([...fresh.assets()].sort());
}

describe('vault_move across the Markdown boundary', () => {
  it('a note moved to a path that is not Markdown is an attachment there and nothing at the old path', async () => {
    await h.call('vault_write', { path: 'a.md', content: '---\ntitle: A\n---\nbody [[x]]\n' });
    await h.call('vault_write', { path: 'x.md', content: 'X\n' });
    const mv = await h.call('vault_move', { from: 'a.md', to: 'b.txt' });
    expect(mv.isError, text(mv)).toBeFalsy();
    expect(h.runtime.index.get('b.txt')).toBeUndefined();
    expect(h.runtime.index.get('a.md')).toBeUndefined();
    expect(h.runtime.index.hasAsset('b.txt')).toBe(true);
    await expectLikeFreshBuild();
  });

  it('an attachment moved to a Markdown path is a note there and no attachment at the old path', async () => {
    await fs.writeFile(path.join(h.root, 'b.txt'), '---\ntitle: B\n---\nbody [[x]]\n');
    await h.call('vault_write', { path: 'x.md', content: 'X\n' });
    h.runtime.index.addAsset('b.txt');
    const mv = await h.call('vault_move', { from: 'b.txt', to: 'a.md' });
    expect(mv.isError, text(mv)).toBeFalsy();
    expect(h.runtime.index.hasAsset('b.txt')).toBe(false);
    expect(h.runtime.index.hasAsset('a.md')).toBe(false);
    expect(h.runtime.index.get('a.md')?.frontmatter).toEqual({ title: 'B' });
    await expectLikeFreshBuild();
  });
});
