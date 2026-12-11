import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, type McpRequestContext } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/logger.ts';
import { createVaultServer } from '../../src/mcp/factory.ts';
import { VaultError } from '../../src/storage/types.ts';
import { applyLinkRewrites, planMove, replanInLock } from '../../src/tools/move.ts';
import type { ToolContext } from '../../src/tools/register.ts';
import { FrontmatterIndex, type IndexEntry } from '../../src/vault/frontmatter-index.ts';
import { VaultGraph } from '../../src/vault/graph.ts';
import type { VaultRuntime } from '../../src/vault/runtime.ts';
import { type Harness, startHarness, text } from './harness.ts';

/**
 * vault_move splices each rewritten link at offsets taken from the index entry the link graph
 * resolved. These tests hold it to one rule: a splice only ever lands in the very text those
 * offsets were computed from. A note that changed in between is rewritten from a fresh plan when
 * the move can still see the change under its lock, and is otherwise left byte-for-byte as the
 * change left it and reported in `failed`.
 */

interface MoveResult {
  linksUpdated: { path: string; count: number }[];
  failed: { path: string; error: string }[];
}

const CHANGED = 'changed while the move ran';

let h: Harness;

beforeEach(async () => {
  h = await startHarness();
});

afterEach(async () => {
  await h.close();
});

/** A write as a tool makes it: through the adapter, then into the index. */
async function toolWrite(p: string, content: string): Promise<void> {
  h.runtime.index.applyNote(await h.runtime.adapter.write(p, content));
}

async function read(p: string): Promise<string> {
  return text(await h.call('vault_read', { path: p }));
}

async function move(from: string, to: string): Promise<MoveResult> {
  const mv = await h.call('vault_move', { from, to });
  expect(mv.isError, text(mv)).toBeFalsy();
  return mv.structuredContent as MoveResult;
}

/** Resolves once vault_move asks the write gate for its lock set, i.e. after its first plan. */
function onMoveLock(src: string, before?: () => Promise<void>): Promise<void> {
  const gate = h.runtime.gate;
  const original = gate.withLock.bind(gate);
  let signal!: () => void;
  const reached = new Promise<void>((resolve) => {
    signal = resolve;
  });
  gate.withLock = (async <T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> => {
    if (paths.includes(src)) {
      signal();
      if (before) await before();
    }
    return original(paths, fn);
  }) as typeof gate.withLock;
  return reached;
}

/** Runs `after` right after the move has renamed the file: after the plan made under the lock. */
function afterAdapterMove(after: () => Promise<void>): void {
  const adapter = h.runtime.adapter;
  const original = adapter.move.bind(adapter);
  adapter.move = (async (...args: Parameters<typeof original>) => {
    const result = await original(...args);
    await after();
    return result;
  }) as typeof original;
}

describe('vault_move rewrites only the text its link offsets came from', () => {
  it('a note written while the move waits for its lock is rewritten at its new position', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    const planned = onMoveLock('b.md');
    // Holds a.md as a tool write would; the move, once planned, queues behind it.
    const writer = h.runtime.gate.withLock(['a.md'], async () => {
      await planned;
      await toolWrite('a.md', 'A longer first line pushes the link along. see [[b]] here\n');
    });
    const result = move('b.md', 'notes/b2.md');
    await writer;
    const body = await result;
    expect(body.failed).toEqual([]);
    expect(body.linksUpdated).toEqual([{ path: 'a.md', count: 1 }]);
    expect(await read('a.md')).toBe('A longer first line pushes the link along. see [[b2]] here\n');
  });

  it('a note whose index entry is replaced after the plan under the lock is reported, not written', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    await h.call('vault_write', { path: 'c.md', content: 'also [[b]]\n' });
    const edited = 'A longer first line pushes the link along. see [[b]] here\n';
    afterAdapterMove(() => toolWrite('a.md', edited));
    const body = await move('b.md', 'notes/b2.md');
    expect(await read('a.md')).toBe(edited);
    expect(body.failed).toEqual([
      { path: 'a.md', error: expect.stringContaining(`${CHANGED}; its links to notes/b2.md`) },
    ]);
    expect(body.linksUpdated).toEqual([{ path: 'c.md', count: 1 }]);
    expect(await read('c.md')).toBe('also [[b2]]\n');
  });

  it('a note changed on disk that the index has not seen yet is reported, not written', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    const edited = 'A longer first line pushes the link along. see [[b]] here\n';
    afterAdapterMove(() => fs.writeFile(path.join(h.root, 'a.md'), edited));
    const body = await move('b.md', 'notes/b2.md');
    expect(await fs.readFile(path.join(h.root, 'a.md'), 'utf8')).toBe(edited);
    expect(body.failed).toEqual([{ path: 'a.md', error: expect.stringContaining(CHANGED) }]);
    expect(body.linksUpdated).toEqual([]);
  });

  it('a link the graph hands back that is not in its note’s current entry is reported and warned', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    await h.call('vault_write', { path: 'c.md', content: 'also [[b]]\n' });
    const graph = h.runtime.graph;
    const backlinks = graph.backlinks.bind(graph);
    // A stale answer: a copy of a.md's link, not the object its current index entry holds.
    graph.backlinks = (p: string) =>
      backlinks(p).map((b) => (b.source === 'a.md' ? { ...b, link: { ...b.link } } : b));

    const log = vi.fn();
    const warn = vi.fn();
    const tc: ToolContext = { runtime: h.runtime, log, warn, readOnly: false };
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    const plan = replanInLock(tc, first, []);
    expect([...plan.rewritesBySource.keys()]).toEqual(['c.md']);
    expect(plan.failed).toEqual([{ path: 'a.md', error: expect.stringContaining(CHANGED) }]);
    // A warning, not a failed call: the move itself succeeds.
    expect(log).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const warned = String(warn.mock.calls[0]?.[0]);
    expect(warned).toMatch(/^vault_move: 1 link/);
    expect(warned).not.toContain('a.md');

    const body = await move('b.md', 'notes/b2.md');
    expect(body.failed).toEqual([{ path: 'a.md', error: expect.stringContaining(CHANGED) }]);
    expect(body.linksUpdated).toEqual([{ path: 'c.md', count: 1 }]);
    expect(await read('a.md')).toBe('see [[b]] here\n');
  });

  it('a folder move rewrites the notes inside it at their new paths', async () => {
    await h.call('vault_write', {
      path: 'folder/p.md',
      content: 'see [[folder/q]] and [[folder/q#H|q]]\n',
    });
    await h.call('vault_write', { path: 'folder/q.md', content: '# H\n' });
    await h.call('vault_write', {
      path: 'r.md',
      content: 'outside [[folder/p]] and [x](folder/q.md)\n',
    });
    const body = await move('folder', 'archive/f2');
    expect(body.failed).toEqual([]);
    expect(await read('archive/f2/p.md')).toBe('see [[archive/f2/q]] and [[archive/f2/q#H|q]]\n');
    expect(await read('r.md')).toBe('outside [[archive/f2/p]] and [x](archive/f2/q.md)\n');
  });

  it('a note that starts linking to the moved note while the move waits is reported, not written', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    await h.call('vault_write', { path: 'c.md', content: 'nothing yet\n' });
    const planned = onMoveLock('b.md');
    const writer = h.runtime.gate.withLock(['b.md'], async () => {
      await planned;
      await toolWrite('c.md', 'now [[b]] too\n');
    });
    const result = move('b.md', 'notes/b2.md');
    await writer;
    const body = await result;
    expect(await read('c.md')).toBe('now [[b]] too\n');
    expect(body.failed).toEqual([{ path: 'c.md', error: expect.stringContaining(CHANGED) }]);
    expect(body.linksUpdated).toEqual([{ path: 'a.md', count: 1 }]);
    expect(await read('a.md')).toBe('see [[b2]] here\n');
  });
});

describe('the server logs a stale backlink as a warning', () => {
  it('one path-free warning line, no error line, and the move succeeds', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    const graph = h.runtime.graph;
    const backlinks = graph.backlinks.bind(graph);
    graph.backlinks = (p: string) => backlinks(p).map((b) => ({ ...b, link: { ...b.link } }));
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
    const server = await createVaultServer({} as McpRequestContext, {
      resolveRuntime: async () => h.runtime,
      logger: logger as unknown as Logger,
    });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client(
      { name: 't', version: '0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(clientSide);
    try {
      const mv = await client.callTool({
        name: 'vault_move',
        arguments: { from: 'b.md', to: 'notes/b2.md' },
      });
      expect(mv.isError, text(mv)).toBeFalsy();
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const line = String(logger.warn.mock.calls[0]?.[0]);
      expect(line).toMatch(/^vault_move: 1 link/);
      expect(line).not.toMatch(/a\.md|b\.md|notes\/b2/);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('vault_move: a read that fails after the rename does not fail the move', () => {
  /** Makes the adapter's next `read` of `p` fail once, as a file another program holds open. */
  function failReadOnce(p: string): void {
    const adapter = h.runtime.adapter;
    const original = adapter.read.bind(adapter);
    let done = false;
    adapter.read = (async (...args: Parameters<typeof original>) => {
      if (!done && args[0] === p) {
        done = true;
        throw new VaultError('IO', `Could not read ${p}.`);
      }
      return original(...args);
    }) as typeof original;
  }

  it('a folder move whose lost note cannot be read at its new path still rewrites the links', async () => {
    await h.call('vault_write', { path: 'f/n.md', content: 'N\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[f/n]] and [[x]]\n' });
    await h.call('vault_write', { path: 'x.md', content: 'X [[f/n]]\n' });
    // The index loses f/n.md during the rename (as a refresh that read after it), and the read
    // that would put it back at g/n.md fails.
    afterAdapterMove(async () => {
      h.runtime.index.remove('f/n.md');
      failReadOnce('g/n.md');
    });
    const mv = await h.call('vault_move', { from: 'f', to: 'g' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as MoveResult;
    expect(body.failed).toEqual([]);
    expect(await read('a.md')).toBe('see [[g/n]] and [[x]]\n');
    expect(await read('x.md')).toBe('X [[g/n]]\n');
  });

  it('a folder move whose lost note shares its bare name with another note names the path', async () => {
    await h.call('vault_write', { path: 'f/n.md', content: 'N\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[n]]\n' });
    // During the rename f/n.md leaves the index and cannot be read back at g/n.md, and another
    // note called n appears: the bare name `n` now resolves ("resolved") to z/n.md alone, which
    // is not the note that moved.
    afterAdapterMove(async () => {
      h.runtime.index.remove('f/n.md');
      failReadOnce('g/n.md');
      await toolWrite('z/n.md', 'other N\n');
    });
    const body = await move('f', 'g');
    expect(body.failed).toEqual([]);
    expect(await read('a.md')).toBe('see [[g/n]]\n');
  });

  it('a single-file move whose new path cannot be read or hashed still rewrites the links', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]]\n' });
    afterAdapterMove(async () => {
      failReadOnce('notes/b2.md');
      const adapter = h.runtime.adapter;
      const hashOf = adapter.hashOf.bind(adapter);
      adapter.hashOf = (async (p: string) => {
        if (p === 'notes/b2.md') throw Object.assign(new Error('held'), { code: 'EBUSY' });
        return hashOf(p);
      }) as typeof hashOf;
    });
    const mv = await h.call('vault_move', { from: 'b.md', to: 'notes/b2.md' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as MoveResult & { hash: string | null };
    expect(body.failed).toEqual([]);
    expect(body.hash).toBeNull();
    expect(body.linksUpdated).toEqual([{ path: 'a.md', count: 1 }]);
    expect(await read('a.md')).toBe('see [[b2]]\n');
  });
});

describe('vault_move: what the index held when the move planned', () => {
  it('a moved note that left the index between the two plans is moved and reported', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    // Between the plans the index drops b.md, as a watcher event during another program's
    // save can do for a moment.
    void onMoveLock('b.md', async () => {
      h.runtime.index.remove('b.md');
    });
    const mv = await h.call('vault_move', { from: 'b.md', to: 'notes/b2.md' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as MoveResult;
    expect(await fs.readFile(path.join(h.root, 'notes/b2.md'), 'utf8')).toBe('B\n');
    expect(await read('a.md')).toBe('see [[b]] here\n');
    expect(body.linksUpdated).toEqual([]);
    expect(body.failed).toEqual([
      { path: 'notes/b2.md', error: expect.stringContaining('links to it were not updated') },
    ]);
    expect(text(mv)).toContain('1 note(s) NOT updated: notes/b2.md');
  });

  it('a note of the folder deleted by another call while the move waited is not reported', async () => {
    await h.call('vault_write', { path: 'f/n.md', content: 'N\n' });
    await h.call('vault_write', { path: 'f/m.md', content: 'M\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[f/n]] and [[f/m]]\n' });
    void onMoveLock('f', async () => {
      const del = await h.call('vault_delete', { path: 'f/n.md', confirm: true });
      expect(del.isError, text(del)).toBeFalsy();
    });
    const mv = await h.call('vault_move', { from: 'f', to: 'g' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as MoveResult;
    expect(body.failed).toEqual([]);
    expect(text(mv)).not.toContain('g/n.md');
    expect(await read('a.md')).toBe('see [[f/n]] and [[g/m]]\n');
  });

  it('a move rewrites links when the index was filled from the machine-local cache', async () => {
    await fs.writeFile(path.join(h.root, 't.md'), '# H\n');
    await fs.writeFile(path.join(h.root, 'a.md'), 'x [[t#H|h]] and [m](t.md)\n');
    const built = await FrontmatterIndex.build(h.runtime.adapter);
    // What the cache file gives back: every entry through JSON, so no object is shared.
    const cached = new Map<string, IndexEntry>(
      built.all().map((e) => [e.path, JSON.parse(JSON.stringify(e)) as IndexEntry]),
    );
    const index = FrontmatterIndex.empty();
    const fill = await index.fill(h.runtime.adapter, undefined, undefined, cached);
    expect(fill.fromCache).toBe(2);
    const graph = new VaultGraph(index);
    const logged: unknown[] = [];
    const tc: ToolContext = {
      runtime: { ...h.runtime, index, graph } as VaultRuntime,
      log: (e) => logged.push(e),
      warn: (m) => logged.push(m),
      readOnly: false,
    };
    const first = await planMove(tc, 't.md', 'm/t2.md', [], undefined);
    const plan = replanInLock(tc, first, []);
    await h.runtime.adapter.move('t.md', 'm/t2.md');
    index.rename('t.md', 'm/t2.md');
    const out = await applyLinkRewrites(tc, plan);
    expect(out).toEqual({ linksUpdated: [{ path: 'a.md', count: 2 }], failed: [] });
    expect(logged).toEqual([]);
    expect(await fs.readFile(path.join(h.root, 'a.md'), 'utf8')).toBe(
      'x [[t2#H|h]] and [m](m/t2.md)\n',
    );
  });
});

describe('vault_move: a source that cannot be read when it is written back', () => {
  /** Makes the real `hashOf` (the check inside `adapter.write` with `expectedHash`) meet a raw
   *  EBUSY once for `name`, as a file another program holds open: it stubs the read that
   *  `hashOf` makes, nothing else. */
  function busyOnceInHashOf(name: string): void {
    const readFile = fs.readFile;
    let done = false;
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(((
      file: Parameters<typeof fs.readFile>[0],
      ...rest: unknown[]
    ) => {
      const inHashOf = (new Error().stack ?? '').includes('hashOf');
      if (!done && inHashOf && String(file).endsWith(`${path.sep}${name}`)) {
        done = true;
        spy.mockRestore();
        const error = Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), {
          code: 'EBUSY',
        });
        return Promise.reject(error);
      }
      return (readFile as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.readFile);
  }

  it('a note: reported as not readable, the other notes still rewritten', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]]\n' });
    await h.call('vault_write', { path: 'c.md', content: 'also [[b]]\n' });
    afterAdapterMove(async () => busyOnceInHashOf('a.md'));
    const mv = await h.call('vault_move', { from: 'b.md', to: 'notes/b2.md' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as MoveResult;
    expect(body.failed).toEqual([{ path: 'a.md', error: 'Could not read a.md.' }]);
    expect(body.linksUpdated).toEqual([{ path: 'c.md', count: 1 }]);
    expect(await read('a.md')).toBe('see [[b]]\n');
    expect(await read('c.md')).toBe('also [[b2]]\n');
    expect(await read('notes/b2.md')).toBe('B\n');
  });

  it('a canvas: reported as not readable, the other canvas still rewritten', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    for (const board of ['one.canvas', 'two.canvas']) {
      await h.call('vault_canvas_add_node', {
        path: board,
        node: { type: 'file', file: 'b.md', x: 0, y: 0, width: 100, height: 100 },
      });
    }
    const before = await fs.readFile(path.join(h.root, 'one.canvas'), 'utf8');
    afterAdapterMove(async () => busyOnceInHashOf('one.canvas'));
    const mv = await h.call('vault_move', { from: 'b.md', to: 'notes/b2.md' });
    expect(mv.isError, text(mv)).toBeFalsy();
    const body = mv.structuredContent as MoveResult;
    expect(body.failed).toEqual([{ path: 'one.canvas', error: 'Could not read one.canvas.' }]);
    expect(await fs.readFile(path.join(h.root, 'one.canvas'), 'utf8')).toBe(before);
    const two = await h.call('vault_canvas_read', { path: 'two.canvas' });
    expect((two.structuredContent as { nodes: { file?: string }[] }).nodes[0]?.file).toBe(
      'notes/b2.md',
    );
  });
});

describe('vault_move: a folder move leaves no moved note missing from the index', () => {
  it('a moved note whose old entry a watcher refresh removed during the rename is read again', async () => {
    // n.md is also a source: it links to another note that moves with it.
    await h.call('vault_write', { path: 'f/n.md', content: 'N [[f/other]]\n' });
    await h.call('vault_write', { path: 'f/other.md', content: 'see [[n]] too\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[n]] and [m](f/n.md)\n' });
    // As a watcher refresh that began before the rename and reads after it: NOT_FOUND, so the
    // refresh removes f/n.md, and the move's index.rename then has nothing to carry.
    afterAdapterMove(() => h.runtime.index.refreshPath(h.runtime.adapter, 'f/n.md'));
    const body = await move('f', 'g');
    expect(h.runtime.index.get('f/n.md')).toBeUndefined();
    expect(h.runtime.index.get('g/n.md')?.path).toBe('g/n.md');
    expect(body.failed).toEqual([]);
    // n is still the only note of that name, so the bare links stay bare.
    expect(await read('a.md')).toBe('see [[n]] and [m](g/n.md)\n');
    expect(await read('g/other.md')).toBe('see [[n]] too\n');
    // Its entry was re-created, but the plan's hash still names its text: rewritten correctly.
    expect(await read('g/n.md')).toBe('N [[g/other]]\n');
  });
});

describe('vault_move cross-checks each backlink against the name tables', () => {
  it('a current link the graph attributes to the wrong note is refused, not rewritten', async () => {
    await h.call('vault_write', { path: 'x.md', content: 'X\n' });
    await h.call('vault_write', { path: 'sub/x.md', content: 'another x\n' });
    const before = 'see [[x]] here\n';
    await h.call('vault_write', { path: 'a.md', content: before });
    await h.call('vault_write', { path: 'c.md', content: 'by path [[./x]]\n' });
    // [[x]] is ambiguous (x.md and sub/x.md). A wrong graph hands a.md's current link to the
    // move of x.md anyway, as one whose dependency tracking missed sub/x.md's arrival would.
    const graph = h.runtime.graph;
    const backlinks = graph.backlinks.bind(graph);
    graph.backlinks = (p: string) => {
      const real = backlinks(p);
      const a = h.runtime.index.get('a.md');
      if (p !== 'x.md' || !a?.links[0]) return real;
      return [...real, { source: 'a.md', link: a.links[0] }];
    };
    const body = await move('x.md', 'y.md');
    expect(await read('a.md')).toBe(before);
    expect(body.failed).toEqual([
      {
        path: 'a.md',
        error:
          'the link index disagreed about this note; its links to y.md were not updated: ' +
          're-read the note and fix them',
      },
    ]);
    expect(body.linksUpdated).toEqual([{ path: 'c.md', count: 1 }]);
  });
});

describe('vault_move scans the index for a backlink the graph did not list', () => {
  /** The graph as one with a dependency-tracking error would have it: `a.md`'s link to `b.md`
   *  is missing from the backlinks, until `refresh()` (when `afterRefresh`) rebuilds them. */
  function graphMissingA(afterRefresh: boolean, source = 'a.md', target = 'b.md'): void {
    const graph = h.runtime.graph;
    const backlinks = graph.backlinks.bind(graph);
    const refresh = graph.refresh.bind(graph);
    let missing = true;
    graph.backlinks = (p: string) =>
      backlinks(p).filter((b) => !(missing && p === target && b.source === source));
    graph.refresh = () => {
      if (afterRefresh) missing = false;
      refresh();
    };
  }

  function context() {
    const warn = vi.fn();
    const tc: ToolContext = { runtime: h.runtime, log: vi.fn(), warn, readOnly: false };
    return { tc, warn };
  }

  it('a link the graph missed is found, the graph is rebuilt and the link is rewritten', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    await h.call('vault_write', { path: 'c.md', content: 'also [[b]]\n' });
    const { tc, warn } = context();
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    graphMissingA(true);
    const plan = replanInLock(tc, first, []);
    expect([...plan.rewritesBySource.keys()].sort()).toEqual(['a.md', 'c.md']);
    expect(plan.failed).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const warned = String(warn.mock.calls[0]?.[0]);
    expect(warned).toMatch(/^vault_move: 1 link/);
    expect(warned).not.toMatch(/a\.md|b\.md|notes\/b2/);
  });

  it('a link the rebuilt graph still does not list is reported, its note left as it is', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    const before = 'see [[b]] here\n';
    await h.call('vault_write', { path: 'a.md', content: before });
    await h.call('vault_write', { path: 'c.md', content: 'also [[b]]\n' });
    const { tc, warn } = context();
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    graphMissingA(false);
    const plan = replanInLock(tc, first, []);
    expect([...plan.rewritesBySource.keys()]).toEqual(['c.md']);
    expect(plan.failed).toEqual([
      {
        path: 'a.md',
        error:
          "the link index did not list this note's links to notes/b2.md; they were not " +
          'updated: re-read the note and fix them',
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const call of warn.mock.calls) expect(String(call[0])).not.toMatch(/a\.md|b\.md|b2/);

    const body = await move('b.md', 'notes/b2.md');
    expect(body.failed).toEqual([{ path: 'a.md', error: expect.stringContaining('did not list') }]);
    expect(body.linksUpdated).toEqual([{ path: 'c.md', count: 1 }]);
    expect(await read('a.md')).toBe(before);
  });

  it('a link the graph missed at both plans is locked, rewritten, and warned about once', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    const { tc, warn } = context();
    graphMissingA(true);
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    expect(first.lockPaths).toContain('a.md');
    const plan = replanInLock(tc, first, []);
    expect([...plan.rewritesBySource.keys()]).toEqual(['a.md']);
    expect(plan.failed).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).not.toMatch(/a\.md|b\.md|b2/);
  });

  it('a link the graph missed at both plans is rewritten by the tool', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] here\n' });
    graphMissingA(true);
    const body = await move('b.md', 'notes/b2.md');
    expect(body.failed).toEqual([]);
    expect(body.linksUpdated).toEqual([{ path: 'a.md', count: 1 }]);
    expect(await read('a.md')).toBe('see [[b2]] here\n');
  });

  it('a link written in path form that the graph missed is found and rewritten', async () => {
    await h.call('vault_write', { path: 'sub/b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[sub/b]] and [[sub/b.md|B]]\n' });
    graphMissingA(true, 'a.md', 'sub/b.md');
    const body = await move('sub/b.md', 'moved/b.md');
    expect(body.failed).toEqual([]);
    expect(await read('a.md')).toBe('see [[moved/b]] and [[moved/b|B]]\n');
  });

  it('a source the graph missed only between the plans is reported as missed, not as changed', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    const { tc, warn } = context();
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    // d.md starts linking to b.md after the lock set was chosen, and the graph misses it.
    const before = 'late [[b]]\n';
    await toolWrite('d.md', before);
    graphMissingA(true, 'd.md');
    const plan = replanInLock(tc, first, []);
    expect(plan.rewritesBySource.size).toBe(0);
    expect(plan.failed).toEqual([
      {
        path: 'd.md',
        error:
          "the link index did not list this note's links to notes/b2.md; they were not " +
          'updated: re-read the note and fix them',
      },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await read('d.md')).toBe(before);
  });

  it('finds a link written in another letter case with its .md: [[B.MD]]', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[B.MD]]\n' });
    const { tc, warn } = context();
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    graphMissingA(true);
    const plan = replanInLock(tc, first, []);
    expect([...plan.rewritesBySource.keys()]).toEqual(['a.md']);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('finds a link to an asset by its full name in another letter case', async () => {
    h.runtime.index.addAsset('img/p.png');
    await h.call('vault_write', { path: 'a.md', content: 'see ![[P.PNG]]\n' });
    const { tc, warn } = context();
    const first = await planMove(tc, 'img/p.png', 'pics/p.png', [], undefined);
    const graph = h.runtime.graph;
    const backlinks = graph.backlinks.bind(graph);
    graph.backlinks = (p: string) => (p === 'img/p.png' ? [] : backlinks(p));
    const plan = replanInLock(tc, first, []);
    expect(warn).toHaveBeenCalledTimes(2); // the stub still hides it after the rebuild
    expect(plan.failed.map((f) => f.path)).toEqual(['a.md']);
  });

  it('says nothing when the graph listed everything', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: 'see [[b]] and [[./b]] and [[x]]\n' });
    const { tc, warn } = context();
    const first = await planMove(tc, 'b.md', 'notes/b2.md', [], undefined);
    const plan = replanInLock(tc, first, []);
    expect(plan.failed).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('vault_move never splices one note at overlapping or repeated spans', () => {
  it('a Markdown link inside a wikilink alias, both to the moved note: refused whole', async () => {
    await h.call('vault_write', { path: 't.md', content: '# H\n' });
    const before = 'x [[t|see [doc](t.md)]] y\n';
    await h.call('vault_write', { path: 'a.md', content: before });
    await h.call('vault_write', { path: 'c.md', content: 'plain [[t]]\n' });
    const body = await move('t.md', 'moved/t2.md');
    expect(await read('a.md')).toBe(before);
    expect(body.failed).toEqual([
      { path: 'a.md', error: expect.stringContaining('overlap; not updated: fix them by hand') },
    ]);
    expect(body.linksUpdated).toEqual([{ path: 'c.md', count: 1 }]);
    expect(await read('c.md')).toBe('plain [[t2]]\n');
  });

  it('a graph that returns each backlink twice: refused, not spliced twice', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    const before = 'see [[b]] here and more text\n';
    await h.call('vault_write', { path: 'a.md', content: before });
    const graph = h.runtime.graph;
    const backlinks = graph.backlinks.bind(graph);
    graph.backlinks = (p: string) => backlinks(p).flatMap((b) => [b, b]);
    const body = await move('b.md', 'notes/b2.md');
    expect(await read('a.md')).toBe(before);
    expect(body.failed).toEqual([
      { path: 'a.md', error: expect.stringContaining('overlap; not updated: fix them by hand') },
    ]);
    expect(body.linksUpdated).toEqual([]);
  });

  it('two adjacent links that do not overlap are both rewritten', async () => {
    await h.call('vault_write', { path: 't.md', content: '# H\n' });
    await h.call('vault_write', { path: 'a.md', content: '[[t]][[t#H|h]][x](t.md)\n' });
    const body = await move('t.md', 'moved/t2.md');
    expect(body.failed).toEqual([]);
    expect(body.linksUpdated).toEqual([{ path: 'a.md', count: 3 }]);
    expect(await read('a.md')).toBe('[[t2]][[t2#H|h]][x](moved/t2.md)\n');
  });
});

describe('vault_move names the notes it did not update in its text', () => {
  async function moveText(from: string, to: string): Promise<string> {
    const mv = await h.call('vault_move', { from, to });
    expect(mv.isError, text(mv)).toBeFalsy();
    return text(mv);
  }

  /** Makes the move's writes to `paths` fail with CONFLICT, as another program's edit would. */
  function refuseWrites(paths: Set<string>): void {
    const adapter = h.runtime.adapter;
    const original = adapter.write.bind(adapter);
    adapter.write = (async (...args: Parameters<typeof original>) => {
      if (paths.has(args[0])) await fs.writeFile(path.join(h.root, args[0]), 'changed elsewhere\n');
      return original(...args);
    }) as typeof original;
  }

  it('says nothing more when every note was updated', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: '[[b]]\n' });
    expect(await moveText('b.md', 'notes/b2.md')).toBe(
      'Moved b.md → notes/b2.md. Updated links in 1 note(s).',
    );
  });

  it('names one note that was not updated', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    await h.call('vault_write', { path: 'a.md', content: '[[b]]\n' });
    await h.call('vault_write', { path: 'c.md', content: '[[b]]\n' });
    refuseWrites(new Set(['a.md']));
    expect(await moveText('b.md', 'notes/b2.md')).toBe(
      'Moved b.md → notes/b2.md. Updated links in 1 note(s). 1 note(s) NOT updated: a.md; ' +
        'see `failed` for the reason.',
    );
  });

  it('names five of seven notes that were not updated, and counts the rest', async () => {
    await h.call('vault_write', { path: 'b.md', content: 'B\n' });
    const names = Array.from({ length: 7 }, (_, i) => `n${i}.md`);
    for (const n of names) await h.call('vault_write', { path: n, content: '[[b]]\n' });
    refuseWrites(new Set(names));
    expect(await moveText('b.md', 'notes/b2.md')).toBe(
      'Moved b.md → notes/b2.md. 7 note(s) NOT updated: n0.md, n1.md, n2.md, n3.md, n4.md, ' +
        'and 2 more; see `failed` for the reason.',
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Property: random notes, random edits at random points of the move, then the move. Every note
// either has its links to the moved note rewritten and every other character unchanged, or is
// byte-identical to what its edit left and is named in `failed`. Never anything else.

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Token = 'word' | 'other' | 'wiki' | 'heading' | 'alias' | 'embed' | 'md';
const TOKENS: readonly Token[] = [
  'word',
  'word',
  'other',
  'wiki',
  'heading',
  'alias',
  'embed',
  'md',
];
const WORDS = ['alpha', 'beta words here', 'x', 'a longer stretch of plain text', '—', 'ü'];
const TARGET_LINKS: ReadonlySet<Token> = new Set(['wiki', 'heading', 'alias', 'embed', 'md']);

/**
 * The move a seed makes. `single`: t.md → moved/t2.md (a new base name). `folder`: tf/ → mf/,
 * which carries tf/t.md to mf/t.md (the base name stays, so bare wikilinks stay as they are and
 * only Markdown links, which carry a path, change).
 */
interface Move {
  from: string;
  to: string;
  target: string;
  movedTarget: string;
  bareAfter: string;
  /** The full-path form a wikilink gets instead when the bare name is not unique at move time. */
  fullAfter: string;
  mdAfter: string;
}
const SINGLE: Move = {
  from: 't.md',
  to: 'moved/t2.md',
  target: 't.md',
  movedTarget: 'moved/t2.md',
  bareAfter: 't2',
  fullAfter: 'moved/t2',
  mdAfter: 'moved/t2.md',
};
const FOLDER: Move = {
  from: 'tf',
  to: 'mf',
  target: 'tf/t.md',
  movedTarget: 'mf/t.md',
  bareAfter: 't',
  fullAfter: 'mf/t',
  mdAfter: 'mf/t.md',
};

/**
 * A note's text before the move, and what a correct rewrite of it reads after `mv`: `after` with
 * bare wikilinks kept bare, `afterFull` with them written as full paths. The move writes a bare
 * wikilink bare when the new base name names exactly one note; the test decides which from the
 * vault's own files (`uniqueOnDisk`), so exactly one form is right.
 */
function render(
  doc: Pick<Doc, 'tokens' | 'words' | 'folder' | 'eol'>,
  mv: Move,
): { before: string; after: string; afterFull: string } {
  return {
    before: renderParts(doc, mv, mv.bareAfter, 0),
    after: renderParts(doc, mv, mv.bareAfter, 1),
    afterFull: renderParts(doc, mv, mv.fullAfter, 1),
  };
}

function renderParts(
  doc: Pick<Doc, 'tokens' | 'words' | 'folder' | 'eol'>,
  mv: Move,
  name: string,
  k: 0 | 1,
): string {
  const up = doc.folder === '' ? '' : '../';
  const b = name;
  const forms: Record<Exclude<Token, 'word'>, [string, string]> = {
    other: ['[[o1]]', '[[o1]]'],
    wiki: ['[[t]]', `[[${b}]]`],
    heading: ['[[t#H]]', `[[${b}#H]]`],
    alias: ['[[t|tee]]', `[[${b}|tee]]`],
    embed: ['![[t]]', `![[${b}]]`],
    md: ['[see](t.md)', `[see](${up}${mv.mdAfter})`],
  };
  const parts = doc.tokens.map((tok, i): [string, string] => {
    if (tok !== 'word') return forms[tok];
    const w = doc.words[i] ?? '';
    return [w, w];
  });
  // Every third token starts a new line, with the note's own line ends.
  return (
    parts.map((p, i) => (i === 0 ? '' : i % 3 === 0 ? doc.eol : ' ') + p[k]).join('') + doc.eol
  );
}

interface Doc {
  path: string;
  folder: string;
  eol: '\n' | '\r\n';
  tokens: Token[];
  words: string[];
}

function randomDoc(r: () => number, p: string, folder: string): Doc {
  const n = 1 + Math.floor(r() * 8);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  return {
    path: p,
    folder,
    eol: r() < 0.3 ? '\r\n' : '\n',
    tokens: Array.from({ length: n }, () => pick(TOKENS)),
    words: Array.from({ length: n }, () => pick(WORDS)),
  };
}

/** Whether exactly one note in the vault (dot folders and `_brainstem/` aside) is named `file`. */
async function uniqueOnDisk(root: string, file: string): Promise<boolean> {
  let count = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === '_brainstem') continue;
      if (e.isDirectory()) await walk(path.join(dir, e.name));
      else if (e.name.toLowerCase() === file.toLowerCase()) count += 1;
    }
  };
  await walk(root);
  return count === 1;
}

/** Writes `content` to `abs` as an editor that saves atomically does: a hidden temp file in the
 *  same folder (the watcher skips dot names), renamed over the note. */
async function saveAtomically(abs: string, content: string): Promise<void> {
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.save.tmp`);
  await fs.writeFile(tmp, content);
  // On Windows a rename over a file whose handle is held for a moment (the watcher's) fails
  // EPERM/EBUSY/EACCES, as the adapter's own renameWithRetry knows: a few short retries.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(tmp, abs);
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

const linksToTarget = (d: Doc) => d.tokens.some((t) => TARGET_LINKS.has(t));

/** The moved note links to itself: by name, by heading, and an anchor-only link (never moved). */
const SELF = { before: '# H\n[[t]] and [[#H]] and [[t#H|self]]\n' };
const selfAfter = (name: string) => `# H\n[[${name}]] and [[#H]] and [[${name}#H|self]]\n`;

describe('vault_move under random edits (property)', () => {
  for (let seed = 1; seed <= 16; seed += 1) {
    it(`seed ${seed}`, async () => {
      const r = prng(seed);
      const mv = r() < 0.5 ? SINGLE : FOLDER;
      await h.call('vault_write', { path: mv.target, content: SELF.before });
      await h.call('vault_write', { path: 'o1.md', content: 'other\n' });
      const docs: Doc[] = [];
      for (let i = 0; i < 8; i += 1) {
        const folder = r() < 0.4 ? 'sub' : '';
        docs.push(randomDoc(r, `${folder === '' ? '' : `${folder}/`}s${i}.md`, folder));
      }
      for (const d of docs) {
        await h.call('vault_write', { path: d.path, content: render(d, mv).before });
      }

      type When = 'before' | 'between' | 'after';
      const edits = new Map<string, { doc: Doc; when: When; disk: boolean }>();
      for (const d of docs) {
        if (r() < 0.5) continue;
        const when = (['before', 'between', 'after'] as const)[Math.floor(r() * 3)] as When;
        const disk = r() < 0.3;
        // A change the server cannot see in time to plan for (on disk only, or after the plan
        // under the lock) is only made to a note that already links to t: a note that starts
        // linking then is the same as one that links to a note that has just moved away.
        if ((disk || when === 'after') && !linksToTarget(d)) continue;
        edits.set(d.path, { doc: randomDoc(r, d.path, d.folder), when, disk });
      }
      const apply = async (when: When) => {
        for (const [p, e] of edits) {
          if (e.when !== when) continue;
          const content = render(e.doc, mv).before;
          // Another program saving atomically (a temp file renamed over the note). A plain
          // writeFile truncates first, and a watcher refresh can read the empty note in between:
          // the index then holds a version with no links for a moment, and a move made in that
          // moment misses them (a backlink the graph does not have is left as it is, unreported).
          if (e.disk) await saveAtomically(path.join(h.root, p), content);
          else await toolWrite(p, content);
        }
      };

      await apply('before');
      void onMoveLock(mv.from, () => apply('between'));
      afterAdapterMove(() => apply('after'));
      const body = await move(mv.from, mv.to);

      const failed = new Map(body.failed.map((f) => [f.path, f.error]));
      const updated = new Set(body.linksUpdated.map((u) => u.path));
      const bare = await uniqueOnDisk(h.root, `${mv.bareAfter}.md`);
      for (const p of updated) expect(failed.has(p), `${p} is in both lists`).toBe(false);
      const check = (p: string, before: string, after: string, label: string, final: string) => {
        if (failed.has(p)) {
          expect(final, label).toBe(before);
          expect(failed.get(p), label).toContain(CHANGED);
        } else {
          expect(final, label).toBe(after);
        }
        if (updated.has(p)) expect(final, `${label}: listed as updated`).not.toBe(before);
        else if (!failed.has(p)) expect(final, `${label}: not listed`).toBe(before);
      };
      for (const d of docs) {
        const e = edits.get(d.path);
        const { before, after, afterFull } = render(e?.doc ?? d, mv);
        const final = await fs.readFile(path.join(h.root, d.path), 'utf8');
        const label = `seed ${seed} ${d.path} (${e ? `edited ${e.when}${e.disk ? ' on disk' : ''}` : 'not edited'})`;
        check(d.path, before, bare ? after : afterFull, label, final);
        if (!e) expect(failed.has(d.path), `${label}: an unedited note must not fail`).toBe(false);
      }
      const moved = await fs.readFile(path.join(h.root, mv.movedTarget), 'utf8');
      const selfForm = selfAfter(bare ? mv.bareAfter : mv.fullAfter);
      check(mv.movedTarget, SELF.before, selfForm, `seed ${seed} the moved note`, moved);
      expect(failed.has(mv.movedTarget)).toBe(false);
    });
  }
});
