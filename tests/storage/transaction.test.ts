import { promises as fs, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import {
  classifyJournal,
  describeError,
  runTransaction,
  scanLeftoverJournals,
  type TxDeps,
  type TxOp,
} from '../../src/storage/transaction.ts';
import { VaultError } from '../../src/storage/types.ts';
import { WriteGate } from '../../src/storage/write-gate.ts';

let root: string;
let adapter: LocalFSAdapter;
let deps: TxDeps;

async function seed(rel: string, content: string): Promise<void> {
  const abs = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
}

function abs(rel: string): string {
  return path.join(root, ...rel.split('/'));
}

async function readText(rel: string): Promise<string> {
  return await fs.readFile(abs(rel), 'utf8');
}

async function exists(rel: string): Promise<boolean> {
  try {
    await fs.stat(abs(rel));
    return true;
  } catch {
    return false;
  }
}

/** Raw bytes of every listed file, so a rollback can be checked byte-for-byte. */
async function snapshot(rels: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of rels) {
    out[rel] = (await fs.readFile(abs(rel))).toString('base64');
  }
  return out;
}

async function txDirs(): Promise<string[]> {
  try {
    return (await fs.readdir(path.join(root, '_brainstem', 'tx'))).sort();
  } catch {
    return [];
  }
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-tx-')));
  adapter = await LocalFSAdapter.create(root, { ripgrepPath: null });
  deps = {
    adapter,
    gate: new WriteGate(),
    vaultRoot: adapter.root,
    stateDir: path.join(adapter.root, '_brainstem'),
  };
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe('runTransaction through a link into the reserved folder', () => {
  const sortedReserved = async () => (await fs.readdir(abs('_brainstem'))).sort();

  beforeEach(async () => {
    await seed('_brainstem/instructions.md', 'reserved text\n');
    await seed('notes/a.md', 'ordinary\n');
    await fs.symlink(abs('_brainstem'), abs('notes/alias'), 'junction');
  });

  it('refuses a write with INVALID_PATH before anything is journalled', async () => {
    const before = await sortedReserved();
    const result = await runTransaction(
      deps,
      [{ op: 'write', path: 'notes/alias/planted.md', content: 'x\n' }],
      {},
    );
    expect(result.applied).toBe(false);
    expect(result.results[0]?.error).toMatch(/^INVALID_PATH: /);
    expect(await sortedReserved()).toEqual(before);
    expect(await txDirs()).toEqual([]);
  });

  it('a dry run answers the same whether or not the name exists behind the link', async () => {
    const run = async (name: string) => {
      const r = await runTransaction(
        deps,
        [{ op: 'write', path: `notes/alias/${name}`, content: 'x\n' }],
        { dryRun: true },
      );
      return JSON.stringify(r, (k, v) =>
        k === 'id' ? undefined : typeof v === 'string' ? v.split(name).join('N') : v,
      );
    };
    const present = await run('instructions.md');
    expect(present).toContain('INVALID_PATH');
    expect(await run('nothing-here.md')).toEqual(present);
  });

  it('applies nothing when the second of two ops leads through the link', async () => {
    const before = await snapshot(['notes/a.md']);
    const result = await runTransaction(
      deps,
      [
        { op: 'write', path: 'notes/b.md', content: 'new\n' },
        { op: 'write', path: 'notes/alias/planted.md', content: 'x\n' },
      ],
      {},
    );
    expect(result.applied).toBe(false);
    expect(result.results[1]?.error).toMatch(/^INVALID_PATH: /);
    expect(await fs.readdir(abs('notes'))).toEqual(expect.not.arrayContaining(['b.md']));
    expect(await snapshot(['notes/a.md'])).toEqual(before);
    expect(await txDirs()).toEqual([]);
    expect(await sortedReserved()).not.toContain('planted.md');
  });
});

describe('runTransaction pre-flight', () => {
  it('writes nothing and reports every op when one op fails pre-flight', async () => {
    await seed('a.md', '# A\n');
    await seed('b.md', '# B\n');
    const before = await snapshot(['a.md', 'b.md']);

    const result = await runTransaction(
      deps,
      [
        { op: 'write', path: 'a.md', content: '# A2\n' },
        {
          op: 'edit',
          path: 'b.md',
          patches: [{ find: '# B', replace: '# B2' }],
          expectedHash: 'f'.repeat(64),
        },
        { op: 'append', path: 'b.md', content: 'tail' },
      ],
      {},
    );

    expect(result.applied).toBe(false);
    expect(result.rolledBack).toBe(false);
    expect(result.journal).toBeUndefined();
    expect(result.results.map((r) => r.ok)).toEqual([true, false, false]);
    expect(result.results[1]?.error).toMatch(/^CONFLICT: /);
    expect(result.results[2]?.error).toMatch(/not attempted/);
    expect(result.touched).toEqual(['a.md', 'b.md']);
    expect(await snapshot(['a.md', 'b.md'])).toEqual(before);
    expect(await txDirs()).toEqual([]);
  });

  it('simulates ops on the same path in sequence so a later op sees the earlier result', async () => {
    await seed('n.md', 'one\n');
    const result = await runTransaction(
      deps,
      [
        { op: 'append', path: 'n.md', content: 'two' },
        { op: 'edit', path: 'n.md', patches: [{ find: 'two', replace: 'three' }] },
      ],
      {},
    );
    expect(result.applied).toBe(true);
    expect(await readText('n.md')).toBe('one\nthree\n');
  });

  it('checks expectedHash of the first op touching a path against the on-disk state', async () => {
    await seed('n.md', 'one\n');
    const onDisk = (await adapter.hashOf('n.md')) as string;
    const result = await runTransaction(
      deps,
      [
        { op: 'append', path: 'n.md', content: 'two', expectedHash: onDisk },
        // The second op must compare against the simulated content, not the stale disk hash.
        { op: 'append', path: 'n.md', content: 'three', expectedHash: onDisk },
      ],
      {},
    );
    expect(result.results[0]?.ok).toBe(true);
    expect(result.results[1]?.ok).toBe(false);
    expect(result.results[1]?.error).toMatch(/^CONFLICT: /);
    expect(await readText('n.md')).toBe('one\n');
  });

  it('refuses a move onto a path an earlier op created, and a delete without confirm', async () => {
    await seed('src.md', 'src\n');
    const clash = await runTransaction(
      deps,
      [
        { op: 'write', path: 'dst.md', content: 'made here\n' },
        { op: 'move', from: 'src.md', to: 'dst.md' },
      ],
      {},
    );
    expect(clash.results[1]?.ok).toBe(false);
    expect(clash.results[1]?.error).toMatch(/^ALREADY_EXISTS: /);
    expect(await exists('dst.md')).toBe(false);

    const noConfirm = await runTransaction(
      deps,
      [{ op: 'delete', path: 'src.md', confirm: false }],
      {},
    );
    expect(noConfirm.results[0]?.error).toMatch(/^CONFIRM_REQUIRED: /);
    expect(await exists('src.md')).toBe(true);
  });

  it('rejects more ops than the cap and more distinct files than the cap', async () => {
    const tooManyOps: TxOp[] = Array.from({ length: 21 }, (_, i) => ({
      op: 'write',
      path: `n${i}.md`,
      content: 'x\n',
    }));
    await expect(runTransaction(deps, tooManyOps, {})).rejects.toThrow(/20 op/);

    // 11 moves touch 22 distinct paths with only 11 ops.
    const tooManyFiles: TxOp[] = Array.from({ length: 11 }, (_, i) => ({
      op: 'move',
      from: `from${i}.md`,
      to: `to${i}.md`,
    }));
    await expect(runTransaction(deps, tooManyFiles, {})).rejects.toThrow(/20 file/);
  });
});

describe('runTransaction dryRun', () => {
  it('returns unified diffs and writes nothing', async () => {
    await seed('a.md', '---\ntype: note\n---\n# A\n');
    const before = await snapshot(['a.md']);

    const result = await runTransaction(
      deps,
      [
        { op: 'edit', path: 'a.md', patches: [{ find: '# A', replace: '# A!' }] },
        { op: 'write', path: 'new.md', content: 'hello\n' },
        { op: 'append', path: 'a.md', content: 'tail' },
        { op: 'frontmatter_update', path: 'a.md', set: { status: 'wip' } },
      ],
      { dryRun: true },
    );

    expect(result.dryRun).toBe(true);
    expect(result.applied).toBe(false);
    expect(result.rolledBack).toBe(false);
    expect(result.results.every((r) => r.ok)).toBe(true);
    expect(result.results[0]?.diff).toContain('+# A!');
    expect(result.results[1]?.diff).toContain('+hello');
    expect(result.results[2]?.diff).toContain('+tail');
    expect(result.results[3]?.diff).toContain('+status: wip');
    expect(result.results.every((r) => r.hash === undefined)).toBe(true);

    expect(await snapshot(['a.md'])).toEqual(before);
    expect(await exists('new.md')).toBe(false);
    expect(await txDirs()).toEqual([]);
  });
});

describe('runTransaction apply', () => {
  it('applies all six op kinds and removes the journal on success', async () => {
    await seed('notes/a.md', '# A\nbody\n');
    await seed('notes/edit.md', 'alpha\n');
    await seed('notes/append.md', 'first\n');
    await seed('notes/fm.md', '---\ntype: note\n---\nbody\n');
    await seed('notes/moved.md', 'move me\n');
    await seed('notes/gone.md', 'delete me\n');

    const result = await runTransaction(
      deps,
      [
        { op: 'write', path: 'notes/a.md', content: '# A2\n' },
        { op: 'edit', path: 'notes/edit.md', patches: [{ find: 'alpha', replace: 'beta' }] },
        { op: 'append', path: 'notes/append.md', content: 'second' },
        {
          op: 'frontmatter_update',
          path: 'notes/fm.md',
          set: { status: 'done' },
          unset: ['type'],
        },
        { op: 'move', from: 'notes/moved.md', to: 'archive/moved.md' },
        { op: 'delete', path: 'notes/gone.md', confirm: true },
      ],
      {},
    );

    expect(result.applied).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.rolledBack).toBe(false);
    expect(result.journal).toBeUndefined();
    expect(result.results.map((r) => r.ok)).toEqual([true, true, true, true, true, true]);
    expect(result.results.map((r) => r.op)).toEqual([
      'write',
      'edit',
      'append',
      'frontmatter_update',
      'move',
      'delete',
    ]);
    // The simulation's hashes must be exactly what the adapter ended up writing.
    expect(result.results[0]?.hash).toBe((await adapter.read('notes/a.md')).hash);
    expect(result.results[1]?.hash).toBe((await adapter.read('notes/edit.md')).hash);
    expect(result.results[2]?.hash).toBe((await adapter.read('notes/append.md')).hash);
    expect(result.results[3]?.hash).toBe((await adapter.read('notes/fm.md')).hash);
    expect(result.results[4]?.hash).toBe((await adapter.read('archive/moved.md')).hash);
    expect(result.results[5]?.hash).toBeUndefined();
    expect(result.touched).toEqual([
      'archive/moved.md',
      'notes/a.md',
      'notes/append.md',
      'notes/edit.md',
      'notes/fm.md',
      'notes/gone.md',
      'notes/moved.md',
    ]);

    expect(await readText('notes/a.md')).toBe('# A2\n');
    expect(await readText('notes/edit.md')).toBe('beta\n');
    expect(await readText('notes/append.md')).toBe('first\nsecond\n');
    expect(await readText('notes/fm.md')).toBe('---\nstatus: done\n---\nbody\n');
    expect(await readText('archive/moved.md')).toBe('move me\n');
    expect(await exists('notes/moved.md')).toBe(false);
    expect(await exists('notes/gone.md')).toBe(false);
    expect(await exists('.trash/notes/gone.md')).toBe(true);
    expect(await txDirs()).toEqual([]);
  });

  it('rolls every touched file back byte-for-byte when an op fails mid-apply', async () => {
    await seed('notes/a.md', '# A\nbody\n');
    await seed('notes/moved.md', 'move me\n');
    await seed('notes/gone.md', 'delete me\n');
    await seed('notes/append.md', 'first\n');
    const paths = ['notes/a.md', 'notes/moved.md', 'notes/gone.md', 'notes/append.md'];
    const before = await snapshot(paths);

    adapter.append = async (): Promise<never> => {
      throw new Error('disk on fire');
    };

    const result = await runTransaction(
      deps,
      [
        { op: 'write', path: 'notes/a.md', content: '# A2\n' },
        { op: 'move', from: 'notes/moved.md', to: 'archive/moved.md' },
        { op: 'delete', path: 'notes/gone.md', confirm: true },
        { op: 'write', path: 'notes/created.md', content: 'new\n' },
        { op: 'append', path: 'notes/append.md', content: 'boom' },
      ],
      {},
    );

    expect(result.applied).toBe(false);
    expect(result.rolledBack).toBe(true);
    expect(result.journal).toBeUndefined();
    expect(result.results.map((r) => r.ok)).toEqual([true, true, true, true, false]);
    // An unexpected (non-VaultError) failure is described generically: its message may name paths.
    expect(result.results[4]?.error).toMatch(/^INTERNAL: /);
    expect(result.results[4]?.error).not.toMatch(/disk on fire/);

    expect(await snapshot(paths)).toEqual(before);
    expect(await exists('archive/moved.md')).toBe(false);
    expect(await exists('notes/created.md')).toBe(false);
    // The soft-deleted copy stays in .trash: nothing is lost, the original is back in place.
    expect(await exists('.trash/notes/gone.md')).toBe(true);
    expect(await txDirs()).toEqual([]);
  });

  it('keeps the journal with its pre-images when the rollback itself fails', async () => {
    await seed('a.md', 'A\n');
    await seed('b.md', 'B\n');

    adapter.append = async (): Promise<never> => {
      throw new Error('disk on fire');
    };
    adapter.hardDelete = async (): Promise<void> => {
      throw new VaultError('IO', 'cannot unlink');
    };

    const result = await runTransaction(
      deps,
      [
        { op: 'write', path: 'a.md', content: 'A2\n' },
        { op: 'write', path: 'created.md', content: 'new\n' },
        { op: 'append', path: 'b.md', content: 'boom' },
      ],
      {},
    );

    expect(result.rolledBack).toBe(false);
    expect(result.journal).toBe(path.join(root, '_brainstem', 'tx', result.id));
    expect(result.results[2]?.error).toMatch(/rollback/i);
    expect(result.results[2]?.error).toContain(result.id);

    const dir = result.journal as string;
    const manifest = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8')) as {
      id: string;
      state: string;
      startedAt: string;
      created: string[];
      preimages: { path: string; file: string }[];
    };
    expect(manifest.id).toBe(result.id);
    // Still "applying": this transaction really is unfinished, so the pre-images matter.
    expect(manifest.state).toBe('applying');
    expect(manifest.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(manifest.created).toEqual(['created.md']);
    expect(manifest.preimages.map((p) => p.path).sort()).toEqual(['a.md', 'b.md']);
    for (const pre of manifest.preimages) {
      const bytes = await fs.readFile(path.join(dir, pre.file), 'utf8');
      expect(bytes).toBe(pre.path === 'a.md' ? 'A\n' : 'B\n');
    }
    // Pre-images were restored before the failing step, so a.md is already back.
    expect(await readText('a.md')).toBe('A\n');
    expect(await txDirs()).toEqual([result.id]);
  });
});

describe('runTransaction journal state', () => {
  async function manifestOf(dir: string): Promise<{ id: string; state: string }> {
    return JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
  }

  it('marks a journal it could not remove as applied, so a leftover never looks like a crash', async () => {
    await seed('a.md', 'A\n');
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(new Error('EBUSY'));
    let result: Awaited<ReturnType<typeof runTransaction>>;
    try {
      result = await runTransaction(deps, [{ op: 'write', path: 'a.md', content: 'A2\n' }], {});
    } finally {
      rm.mockRestore();
    }

    expect(result.applied).toBe(true);
    expect(result.journal).toBe(path.join(root, '_brainstem', 'tx', result.id));
    expect(await readText('a.md')).toBe('A2\n');
    const manifest = await manifestOf(result.journal as string);
    expect(manifest.state).toBe('applied');
    expect(classifyJournal(JSON.stringify(manifest)).needsRestore).toBe(false);
  });

  it('marks a journal left after a successful rollback as rolled-back', async () => {
    await seed('a.md', 'A\n');
    await seed('b.md', 'B\n');
    adapter.append = async (): Promise<never> => {
      throw new Error('disk on fire');
    };
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(new Error('EBUSY'));
    let result: Awaited<ReturnType<typeof runTransaction>>;
    try {
      result = await runTransaction(
        deps,
        [
          { op: 'write', path: 'a.md', content: 'A2\n' },
          { op: 'append', path: 'b.md', content: 'boom' },
        ],
        {},
      );
    } finally {
      rm.mockRestore();
    }

    expect(result.rolledBack).toBe(true);
    expect(result.journal).toBe(path.join(root, '_brainstem', 'tx', result.id));
    expect(await readText('a.md')).toBe('A\n');
    const manifest = await manifestOf(result.journal as string);
    expect(manifest.state).toBe('rolled-back');
    expect(classifyJournal(JSON.stringify(manifest)).needsRestore).toBe(false);
  });

  it('restores the original bytes of a path that was moved and then edited under its new name', async () => {
    await seed('a.md', 'original\n');
    const before = await snapshot(['a.md']);
    adapter.append = async (): Promise<never> => {
      throw new Error('disk on fire');
    };

    const result = await runTransaction(
      deps,
      [
        { op: 'move', from: 'a.md', to: 'b.md' },
        { op: 'edit', path: 'b.md', patches: [{ find: 'original', replace: 'edited' }] },
        { op: 'append', path: 'c.md', content: 'boom' },
      ],
      {},
    );

    expect(result.rolledBack).toBe(true);
    // Undoing the rename instead of restoring the pre-image would put "edited" back under a.md.
    expect(await snapshot(['a.md'])).toEqual(before);
    expect(await readText('a.md')).toBe('original\n');
    expect(await exists('b.md')).toBe(false);
    expect(await exists('c.md')).toBe(false);
    expect(await txDirs()).toEqual([]);
  });
});

describe('classifyJournal', () => {
  const base = { id: 'tx-1', startedAt: '2026-08-30T10:00:00.000Z' };

  it('never advises restoring the pre-images of a finished transaction', () => {
    for (const state of ['applied', 'rolled-back']) {
      const status = classifyJournal(JSON.stringify({ ...base, state }));
      expect(status.state).toBe(state);
      expect(status.id).toBe('tx-1');
      expect(status.startedAt).toBe('2026-08-30T10:00:00.000Z');
      expect(status.needsRestore).toBe(false);
      expect(status.message).toMatch(/safe to delete/);
    }
  });

  it('flags an unfinished transaction', () => {
    const status = classifyJournal(JSON.stringify({ ...base, state: 'applying' }));
    expect(status.state).toBe('applying');
    expect(status.needsRestore).toBe(true);
    expect(status.message).toMatch(/originals/);
  });

  it('treats a missing, unparseable or unknown-state manifest as unfinished', () => {
    for (const input of [
      null,
      'not json',
      '[]',
      '{}',
      JSON.stringify({ ...base, state: 'weird' }),
    ]) {
      const status = classifyJournal(input);
      expect(status.state, String(input)).toBe('unknown');
      expect(status.needsRestore, String(input)).toBe(true);
    }
    expect(classifyJournal(null).id).toBeNull();
  });
});

describe('runTransaction append — unique: "line"', () => {
  it('skips only an identical trimmed line, unlike unique: true which compares link targets', async () => {
    await seed('log.md', '- 2026-03-01 — away, covered by [[Bob Jones]]\n');

    const lineMode = await runTransaction(
      deps,
      [
        {
          op: 'append',
          path: 'log.md',
          content: '- 2026-04-02 — away, covered by [[Bob Jones]]',
          unique: 'line',
        },
      ],
      {},
    );
    expect(lineMode.results[0]?.skipped).toBeUndefined();
    expect(await readText('log.md')).toBe(
      '- 2026-03-01 — away, covered by [[Bob Jones]]\n- 2026-04-02 — away, covered by [[Bob Jones]]\n',
    );

    const exactRepeat = await runTransaction(
      deps,
      [
        {
          op: 'append',
          path: 'log.md',
          content: '- 2026-04-02 — away, covered by [[Bob Jones]]',
          unique: 'line',
        },
      ],
      {},
    );
    expect(exactRepeat.results[0]?.skipped).toBe(true);
    expect(await readText('log.md')).toBe(
      '- 2026-03-01 — away, covered by [[Bob Jones]]\n- 2026-04-02 — away, covered by [[Bob Jones]]\n',
    );
  });

  it('without a graph dep, unique: true still falls back to the default canon', async () => {
    await seed('related.md', '- Author of [[people/Alice Smith]]\n');
    // `deps` here (module-level beforeEach) carries no `graph` — proving the plain default canon
    // alone already recognises a full path and a bare name as the same target.
    const result = await runTransaction(
      deps,
      [{ op: 'append', path: 'related.md', content: '- Author of [[Alice Smith]]', unique: true }],
      {},
    );
    expect(result.results[0]?.skipped).toBe(true);
    expect(await readText('related.md')).toBe('- Author of [[people/Alice Smith]]\n');
  });
});

describe('scanLeftoverJournals (the shared boot scan behind src/main.ts and src/stdio-main.ts)', () => {
  it('resolves to [] when tx/ does not exist yet — the common case', async () => {
    expect(await scanLeftoverJournals(deps.stateDir)).toEqual([]);
  });

  it('classifies every leftover journal directory, one entry per transaction', async () => {
    await seed('a.md', 'A\n');
    await seed('b.md', 'B\n');
    adapter.append = async (): Promise<never> => {
      throw new Error('disk on fire');
    };
    // fs.rm mocked to fail for both runs below, so closeJournal() can't remove either journal —
    // exactly the existing "keeps a leftover journal" pattern (see the tests above), just run
    // twice so scanLeftoverJournals has one of each terminal state to classify.
    const rm = vi.spyOn(fs, 'rm').mockRejectedValue(new Error('EBUSY'));
    let rolledBack: Awaited<ReturnType<typeof runTransaction>>;
    let applied: Awaited<ReturnType<typeof runTransaction>>;
    try {
      rolledBack = await runTransaction(
        deps,
        [
          { op: 'write', path: 'a.md', content: 'A2\n' },
          { op: 'append', path: 'b.md', content: 'boom' },
        ],
        {},
      );
      adapter.append = LocalFSAdapter.prototype.append.bind(adapter);
      applied = await runTransaction(deps, [{ op: 'write', path: 'a.md', content: 'A3\n' }], {});
    } finally {
      rm.mockRestore();
    }

    const leftovers = await scanLeftoverJournals(deps.stateDir);
    expect(leftovers.map((l) => l.transaction).sort()).toEqual([rolledBack.id, applied.id].sort());
    const rolledEntry = leftovers.find((l) => l.transaction === rolledBack.id);
    expect(rolledEntry?.state).toBe('rolled-back');
    expect(rolledEntry?.needsRestore).toBe(false);
    const appliedEntry = leftovers.find((l) => l.transaction === applied.id);
    expect(appliedEntry?.state).toBe('applied');
    expect(appliedEntry?.needsRestore).toBe(false);
  });

  it('propagates a genuine read failure of tx/ (not ENOENT) instead of swallowing it', async () => {
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation(async (p: unknown) => {
      if (String(p).endsWith(path.join('_brainstem', 'tx'))) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return [];
    });
    try {
      await expect(scanLeftoverJournals(deps.stateDir)).rejects.toThrow('EACCES');
    } finally {
      readdir.mockRestore();
    }
  });
});

describe('runTransaction with the journal on a different filesystem than the vault', () => {
  // /dev/shm is a tmpfs on Linux, distinct from wherever os.tmpdir() (the vault root below) lives
  // — proves the journal<->vault copies survive crossing a real filesystem boundary (fs.rename
  // fails EXDEV across devices; fs.copyFile does not). Skipped where /dev/shm doesn't exist or
  // isn't writable (non-Linux CI).
  const SHM = '/dev/shm';

  /** Synchronous (test collection happens before any `beforeEach`/async setup runs) — just an
   *  existence + writability probe, cheap enough to do at describe-time. */
  function shmAvailable(): boolean {
    if (process.platform !== 'linux') return false;
    try {
      const probe = path.join(SHM, `brainstem-tx-xfs-probe-${process.pid}`);
      writeFileSync(probe, '');
      rmSync(probe, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  it.runIf(shmAvailable())(
    'applies a transaction whose journal lives on tmpfs while the vault stays on the default filesystem',
    async () => {
      const shmRoot = await fs.mkdtemp(path.join(SHM, 'brainstem-tx-xfs-'));
      try {
        const xDeps: TxDeps = { ...deps, stateDir: path.join(shmRoot, '_brainstem') };
        await seed('a.md', 'A\n');
        const result = await runTransaction(
          xDeps,
          [{ op: 'write', path: 'a.md', content: 'A2\n' }],
          {},
        );
        expect(result.applied).toBe(true);
        expect(await readText('a.md')).toBe('A2\n');
        // the journal was cleaned up after a successful apply
        expect(await fs.readdir(path.join(shmRoot, '_brainstem', 'tx')).catch(() => [])).toEqual(
          [],
        );
      } finally {
        await fs.rm(shmRoot, { recursive: true, force: true });
      }
    },
  );

  it.runIf(shmAvailable())(
    'rolls back across the filesystem boundary: pre-images copied from tmpfs restore the vault byte-for-byte',
    async () => {
      const shmRoot = await fs.mkdtemp(path.join(SHM, 'brainstem-tx-xfs-'));
      try {
        const xDeps: TxDeps = { ...deps, stateDir: path.join(shmRoot, '_brainstem') };
        await seed('a.md', 'original A\n');
        await seed('b.md', 'original B\n');
        const before = await snapshot(['a.md', 'b.md']);
        adapter.append = async (): Promise<never> => {
          throw new Error('disk on fire');
        };

        const result = await runTransaction(
          xDeps,
          [
            { op: 'write', path: 'a.md', content: 'changed A\n' },
            { op: 'append', path: 'b.md', content: 'boom' },
          ],
          {},
        );

        expect(result.applied).toBe(false);
        expect(result.rolledBack).toBe(true);
        expect(await snapshot(['a.md', 'b.md'])).toEqual(before);
        expect(await fs.readdir(path.join(shmRoot, '_brainstem', 'tx')).catch(() => [])).toEqual(
          [],
        );
      } finally {
        await fs.rm(shmRoot, { recursive: true, force: true });
      }
    },
  );
});

describe('a folder that cannot be created', () => {
  it('is reported without the vault location or the raw system message', async () => {
    await seed('notes/a.md', 'ordinary\n');
    // A dangling link: mkdir of the link's own path fails, naming the absolute path.
    await fs.symlink(abs('_brainstem/newdir'), abs('notes/dangdir'), 'junction');
    const result = await runTransaction(
      deps,
      [{ op: 'write', path: 'notes/dangdir/t.md', content: 'x\n' }],
      {},
    );
    expect(result.applied).toBe(false);
    const text = JSON.stringify(result);
    expect(text).not.toContain(root);
    expect(text).not.toContain(path.basename(root));
    expect(text).not.toContain('mkdir');
    expect(result.results[0]?.error).toContain('IO: Could not create folder notes/dangdir.');
    expect(await exists('_brainstem/newdir')).toBe(false);
  });
});

describe('describeError', () => {
  it('names a VaultError by its code and message', () => {
    expect(describeError(new VaultError('CONFLICT', 'changed'))).toBe('CONFLICT: changed');
  });

  it('does not pass a plain error message through', () => {
    const text = describeError(new Error(`ENOENT: no such file, mkdir '${root}'`));
    expect(text).not.toContain(root);
    expect(text).toMatch(/^INTERNAL: /);
  });

  it('keeps the error code of an unexpected error, never its message or path', () => {
    const error = Object.assign(new Error(`ENOSPC: no space left, write '${root}/x.md'`), {
      code: 'ENOSPC',
    });
    const text = describeError(error);
    expect(text).toMatch(/^INTERNAL \(ENOSPC\): unexpected error/);
    expect(text).not.toContain(root);
    expect(text).not.toContain('no space left');
  });

  it.each(['/tmp/x', 42, 'enoent', 'E NOENT'])('does not echo a code of %j', (value) => {
    const text = describeError(Object.assign(new Error('boom'), { code: value }));
    expect(text).toMatch(/^INTERNAL: unexpected error/);
    expect(text).not.toContain(String(value));
  });
});
