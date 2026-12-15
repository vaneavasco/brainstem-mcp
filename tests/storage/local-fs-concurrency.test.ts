import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIST_STAT_CONCURRENCY } from '../../src/storage/limits.ts';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import { VaultError } from '../../src/storage/types.ts';

// The adapter's constructor is private, so the two seams (`read`, public, and `statOrNull`,
// protected) are wrapped on the instance: the wrapper counts calls in flight and lets a test
// delay, fail or blank chosen paths.
type Seams = {
  read: (p: string) => Promise<unknown>;
  statOrNull: (abs: string) => Promise<unknown>;
};

let root: string;
let vault: LocalFSAdapter;
let inFlight = 0;
let maxInFlight = 0;

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wrap one seam: count it in flight, then run `behave` (a delay, a failure, or nothing). */
function wrap(
  name: keyof Seams,
  behave: (arg: string) => Promise<'null' | undefined> = async () => undefined,
): void {
  const seams = vault as unknown as Seams;
  const original = seams[name].bind(vault);
  seams[name] = async (arg: string) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if ((await behave(arg)) === 'null') return null;
      return await original(arg);
    } finally {
      inFlight--;
    }
  };
}

beforeEach(async () => {
  // The adapter resolves its root with realpath; compare against the same spelling (macOS /var, Windows 8.3).
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-conc-')));
  vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
  inFlight = 0;
  maxInFlight = 0;
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('batchRead', () => {
  it('keeps input order while its reads overlap', async () => {
    for (const n of ['a', 'b', 'c']) await vault.write(`${n}.md`, `${n}\n`);
    const delays: Record<string, number> = { 'a.md': 60, 'b.md': 30, 'c.md': 0 };
    wrap('read', async (p) => {
      await tick(delays[p] ?? 0);
      return undefined;
    });
    const r = await vault.batchRead(['a.md', 'missing.md', 'b.md', 'c.md']);
    expect(r.notes.map((n) => n.path)).toEqual(['a.md', 'b.md', 'c.md']);
    expect(r.missing).toEqual(['missing.md']);
    expect(r.failed).toEqual([]);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('throws the earliest non-vault error, after every read has settled', async () => {
    for (const n of ['a', 'b', 'c', 'd']) await vault.write(`${n}.md`, `${n}\n`);
    wrap('read', async (p) => {
      if (p === 'b.md') {
        await tick(40);
        throw new Error('boom-b');
      }
      if (p === 'd.md') throw new Error('boom-d');
      await tick(80);
      return undefined;
    });
    await expect(vault.batchRead(['a.md', 'b.md', 'c.md', 'd.md'])).rejects.toThrow('boom-b');
    expect(inFlight).toBe(0);
  });
});

describe('list', () => {
  async function seedTree(): Promise<void> {
    await fs.mkdir(path.join(root, 'alpha/inner'), { recursive: true });
    await fs.mkdir(path.join(root, 'bulk'), { recursive: true });
    await fs.mkdir(path.join(root, 'zeta'), { recursive: true });
    await fs.writeFile(path.join(root, 'top.md'), 'x');
    await fs.writeFile(path.join(root, '.hidden.md'), 'x');
    await fs.writeFile(path.join(root, 'alpha/one.md'), 'x');
    await fs.writeFile(path.join(root, 'alpha/inner/deep.md'), 'x');
    await fs.writeFile(path.join(root, 'zeta/last.md'), 'x');
    for (let i = 0; i < 100; i++) {
      await fs.writeFile(path.join(root, 'bulk', `n${String(i).padStart(3, '0')}.md`), 'x');
    }
  }

  it('returns what a one-at-a-time walk returns, with at most LIST_STAT_CONCURRENCY stats', async () => {
    await seedTree();
    const sequential = await vault.list('', { depth: Number.POSITIVE_INFINITY });
    // The reference is built independently of the adapter: entries in the walk's order.
    const names = (d: string) =>
      fs
        .readdir(path.join(root, d), { withFileTypes: true })
        .then((es) => es.sort((a, b) => a.name.localeCompare(b.name, 'en')));
    const reference: { path: string; kind: string }[] = [];
    const visit = async (d: string): Promise<void> => {
      for (const e of await names(d)) {
        if (e.name.startsWith('.')) continue;
        const rel = d === '' ? e.name : `${d}/${e.name}`;
        if (e.isDirectory()) {
          reference.push({ path: rel, kind: 'dir' });
          await visit(rel);
        } else reference.push({ path: rel, kind: 'file' });
      }
    };
    await visit('');
    expect(sequential.map((e) => ({ path: e.path, kind: e.kind }))).toEqual(reference);

    wrap('statOrNull', async () => {
      await tick(2);
      return undefined;
    });
    const concurrent = await vault.list('', { depth: Number.POSITIVE_INFINITY });
    expect(concurrent).toEqual(sequential);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(LIST_STAT_CONCURRENCY);
  });

  it('leaves out a file that disappears before its stat', async () => {
    await seedTree();
    wrap('statOrNull', async (abs) =>
      abs.endsWith(`${path.sep}n007.md`) ? ('null' as const) : undefined,
    );
    const entries = await vault.list('bulk');
    expect(entries).toHaveLength(99);
    expect(entries.map((e) => e.path)).not.toContain('bulk/n007.md');
    expect(entries.map((e) => e.path)).toContain('bulk/n008.md');
  });

  it('does not stat what the filters leave out', async () => {
    await seedTree();
    const statted: string[] = [];
    wrap('statOrNull', async (abs) => {
      statted.push(abs);
      return undefined;
    });
    await vault.list('', { depth: Number.POSITIVE_INFINITY, glob: 'bulk/n00*.md' });
    expect(statted.filter((a) => !a.endsWith('bulk') && a !== root).length).toBe(10);
    statted.length = 0;
    await vault.list('', { includeFiles: false, depth: Number.POSITIVE_INFINITY });
    expect(statted).toEqual([root]);
  });

  it('throws the IO error of the earliest failing file, after the group has settled', async () => {
    await seedTree();
    wrap('statOrNull', async (abs) => {
      if (abs.endsWith(`${path.sep}n010.md`)) {
        await tick(40);
        throw new VaultError('IO', 'Could not stat bulk/n010.md.');
      }
      if (abs.endsWith(`${path.sep}n020.md`)) throw new VaultError('IO', 'Could not stat n020.');
      await tick(60);
      return undefined;
    });
    await expect(vault.list('bulk')).rejects.toThrow('Could not stat bulk/n010.md.');
    expect(inFlight).toBe(0);
  });
});
