import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Harness, startHarness, text } from './harness.ts';

/**
 * A tool that reads a file under its lock, changes the text and writes it back must write with
 * the hash of what it read, even when the caller gave no `expectedHash`: another program (Obsidian,
 * a sync client) that edits the file between that read and that write must get a CONFLICT, not
 * have its edit overwritten.
 */

let h: Harness;

beforeEach(async () => {
  h = await startHarness();
});

afterEach(async () => {
  await h.close();
});

/** Another program writes `content` to `p` right before the tool's next write to `p`. */
function editBeforeNextWrite(p: string, content: string): void {
  const adapter = h.runtime.adapter;
  const original = adapter.write.bind(adapter);
  let done = false;
  adapter.write = (async (...args: Parameters<typeof original>) => {
    if (!done && args[0] === p) {
      done = true;
      await fs.writeFile(path.join(h.root, p), content);
    }
    return original(...args);
  }) as typeof original;
}

const disk = (p: string) => fs.readFile(path.join(h.root, p), 'utf8');

async function expectConflict(name: string, args: Record<string, unknown>): Promise<void> {
  const result = await h.call(name, args);
  expect(result.isError, text(result)).toBe(true);
  expect(text(result)).toContain('CONFLICT');
}

describe('vault_append with a heading', () => {
  it('answers CONFLICT and keeps an edit made between its read and its write', async () => {
    await h.call('vault_write', { path: 'n.md', content: '# A\none\n# B\ntwo\n' });
    const other = '# A\none\nanother program wrote this\n# B\ntwo\n';
    editBeforeNextWrite('n.md', other);
    await expectConflict('vault_append', { path: 'n.md', heading: 'A', content: 'mine' });
    expect(await disk('n.md')).toBe(other);
  });
});

describe('the canvas tools', () => {
  const board = 'b.canvas';
  const node = (id: string, x: number) => ({
    id,
    type: 'text',
    text: id,
    x,
    y: 0,
    width: 100,
    height: 50,
  });
  const other = JSON.stringify({
    nodes: [node('a', 0), node('b', 200), node('z', 400)],
    edges: [],
  });

  beforeEach(async () => {
    await h.call('vault_canvas_add_node', { path: board, node: node('a', 0) });
    await h.call('vault_canvas_add_node', { path: board, node: node('b', 200) });
  });

  it('vault_canvas_add_node', async () => {
    editBeforeNextWrite(board, other);
    await expectConflict('vault_canvas_add_node', { path: board, node: node('c', 600) });
    expect(await disk(board)).toBe(other);
  });

  it('vault_canvas_add_edge', async () => {
    editBeforeNextWrite(board, other);
    await expectConflict('vault_canvas_add_edge', {
      path: board,
      edge: { fromNode: 'a', toNode: 'b' },
    });
    expect(await disk(board)).toBe(other);
  });

  it('vault_canvas_update_node', async () => {
    editBeforeNextWrite(board, other);
    await expectConflict('vault_canvas_update_node', {
      path: board,
      id: 'a',
      patch: { text: 'changed' },
    });
    expect(await disk(board)).toBe(other);
  });

  it('vault_canvas_remove', async () => {
    editBeforeNextWrite(board, other);
    await expectConflict('vault_canvas_remove', { path: board, nodeIds: ['b'] });
    expect(await disk(board)).toBe(other);
  });
});

/** The file holds `a` when the caller reads it, `b` when the tool reads it, and `a` again as soon
 *  as that read is over (so when the tool writes). The tool's own read is not what the caller saw. */
function swapAroundTheRead(p: string, a: string, b: string): void {
  const adapter = h.runtime.adapter;
  const read = adapter.read.bind(adapter);
  let done = false;
  adapter.read = (async (...args: Parameters<typeof read>) => {
    if (done || args[0] !== p) return read(...args);
    done = true;
    await fs.writeFile(path.join(h.root, p), b);
    const note = await read(...args);
    await fs.writeFile(path.join(h.root, p), a);
    return note;
  }) as typeof read;
}

const hashOfWritten = (result: Awaited<ReturnType<Harness['call']>>): string =>
  (result.structuredContent as { hash: string }).hash;

describe('a caller hash is compared with what the tool itself read', () => {
  it('vault_append with a heading: a change to B and back to A is a CONFLICT, the file keeps A', async () => {
    const a = '# A\none\n# B\ntwo\n';
    const written = await h.call('vault_write', { path: 'n.md', content: a });
    swapAroundTheRead('n.md', a, '# A\nanother program\n# B\ntwo\n');
    await expectConflict('vault_append', {
      path: 'n.md',
      heading: 'A',
      content: 'mine',
      expectedHash: hashOfWritten(written),
    });
    expect(await disk('n.md')).toBe(a);
  });

  it('vault_canvas_add_edge: a change to B and back to A is a CONFLICT, the file keeps A', async () => {
    const node = (id: string, x: number) => ({
      id,
      type: 'text',
      text: id,
      x,
      y: 0,
      width: 100,
      height: 50,
    });
    await h.call('vault_canvas_add_node', { path: 'c.canvas', node: node('a', 0) });
    const added = await h.call('vault_canvas_add_node', { path: 'c.canvas', node: node('b', 200) });
    const a = await disk('c.canvas');
    swapAroundTheRead(
      'c.canvas',
      a,
      JSON.stringify({ nodes: [node('a', 0), node('b', 200), node('z', 400)], edges: [] }),
    );
    await expectConflict('vault_canvas_add_edge', {
      path: 'c.canvas',
      edge: { fromNode: 'a', toNode: 'b' },
      expectedHash: hashOfWritten(added),
    });
    expect(await disk('c.canvas')).toBe(a);
  });

  it('a matching hash still writes and a stale hash is still a CONFLICT', async () => {
    const a = '# A\none\n';
    const written = await h.call('vault_write', { path: 'm.md', content: a });
    await expectConflict('vault_append', {
      path: 'm.md',
      heading: 'A',
      content: 'x',
      expectedHash: 'f'.repeat(64),
    });
    const ok = await h.call('vault_append', {
      path: 'm.md',
      heading: 'A',
      content: 'x',
      expectedHash: hashOfWritten(written),
    });
    expect(ok.isError, text(ok)).not.toBe(true);
    expect(await disk('m.md')).toContain('x');
  });
});
