import { type BigIntStats, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import { runTransaction } from '../../src/storage/transaction.ts';
import { VaultError } from '../../src/storage/types.ts';
import { WriteGate } from '../../src/storage/write-gate.ts';
import { FrontmatterIndex } from '../../src/vault/frontmatter-index.ts';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';

const RESERVED_TEXT = 'reserved text needle\n';

/** The VaultError code of a rejected promise; fails when the promise resolves. */
async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof VaultError) return e.code;
    throw e;
  }
  throw new Error('expected a VaultError');
}

/** Same as code(), but reports 'RESOLVED' instead of failing, so later checks still run. */
async function codeOrResolved(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof VaultError) return e.code;
    throw e;
  }
  return 'RESOLVED';
}

/** The 8.3 short name of `dir` (default `_brainstem`) in `root`, found by identity among
 *  `<prefix>~1` … `<prefix>~9`; null when there is none. */
async function findAlias(
  root: string,
  dir = '_brainstem',
  prefix = '_BRAIN',
): Promise<string | null> {
  const real = await fs.stat(path.join(root, dir), { bigint: true });
  for (let n = 1; n <= 9; n++) {
    const candidate = `${prefix}~${n}`;
    let st: BigIntStats;
    try {
      st = await fs.stat(path.join(root, candidate), { bigint: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    if (st.dev === real.dev && st.ino === real.ino) return candidate;
  }
  return null;
}

/** Both search engines the way local-fs-core.test.ts runs them: builtin always, ripgrep when found. */
const ENGINES: { name: string; ripgrepPath: string | null }[] = [
  { name: 'builtin', ripgrepPath: null },
  ...(TEST_RIPGREP !== null ? [{ name: 'ripgrep', ripgrepPath: TEST_RIPGREP }] : []),
];

describe.skipIf(process.platform !== 'win32')(
  'the reserved folder typed by its Windows short name',
  () => {
    let root: string;
    let alias: string | null;

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-alias-'));
      await fs.mkdir(path.join(root, '_brainstem'));
      await fs.writeFile(path.join(root, '_brainstem', 'instructions.md'), RESERVED_TEXT);
      await fs.mkdir(path.join(root, 'notes'));
      await fs.writeFile(path.join(root, 'notes', 'a.md'), 'ordinary note\n');
      alias = await findAlias(root);
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    function needAlias(ctx: { skip: (note?: string) => never }): string {
      if (alias === null) {
        if (process.env.CI) {
          throw new Error(
            "the runner's temp volume keeps no 8.3 short names, so this block proves nothing there",
          );
        }
        ctx.skip('this volume keeps no 8.3 short names, so there is no alias');
      }
      return alias as string;
    }

    it('sanity: the short name really opens the reserved folder', async (ctx) => {
      const a = needAlias(ctx);
      expect(await fs.readFile(path.join(root, a, 'instructions.md'), 'utf8')).toBe(RESERVED_TEXT);
    });

    it('read refuses the short name', async (ctx) => {
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.read(`${a}/instructions.md`))).toBe('INVALID_PATH');
    });

    it('write refuses the short name and plants nothing', async (ctx) => {
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      const result = await codeOrResolved(vault.write(`${a}/planted.md`, 'planted\n'));
      const planted = await fs.access(path.join(root, '_brainstem', 'planted.md')).then(
        () => true,
        () => false,
      );
      expect({ result, planted }).toEqual({ result: 'INVALID_PATH', planted: false });
    });

    it('list refuses the short name as the base folder', async (ctx) => {
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.list(a))).toBe('INVALID_PATH');
    });

    it('search (builtin engine) refuses the short name as pathPrefix', async (ctx) => {
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.search('needle', { pathPrefix: a }))).toBe('INVALID_PATH');
    });

    it('search (ripgrep) refuses the short name as pathPrefix', async (ctx) => {
      if (TEST_RIPGREP === null) ctx.skip('no ripgrep available for this test');
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: TEST_RIPGREP });
      expect(await code(vault.search('needle', { pathPrefix: a }))).toBe('INVALID_PATH');
    });

    it('move out of and into the short name is refused', async (ctx) => {
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.move(`${a}/instructions.md`, 'notes/out.md'))).toBe('INVALID_PATH');
      expect(await code(vault.move('notes/a.md', `${a}/moved.md`))).toBe('INVALID_PATH');
      const names = (await fs.readdir(path.join(root, '_brainstem'))).sort();
      expect(names).toEqual(['instructions.md']);
      expect(await fs.readdir(path.join(root, 'notes'))).toEqual(['a.md']);
    });

    it('the delete call is refused for a file behind the short name', async (ctx) => {
      const a = needAlias(ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.softDelete(`${a}/instructions.md`, true))).toBe('INVALID_PATH');
      expect(await fs.readFile(path.join(root, '_brainstem', 'instructions.md'), 'utf8')).toBe(
        RESERVED_TEXT,
      );
    });

    for (const engine of ENGINES) {
      it(`search with named paths (${engine.name}) drops the short name`, async (ctx) => {
        const a = needAlias(ctx);
        const vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
        const found = await vault.search('needle', { paths: [`${a}/instructions.md`] });
        expect(found.map((m) => m.path)).toEqual([]);
      });
    }

    it('a transaction write through the short name is refused and plants nothing', async (ctx) => {
      const a = needAlias(ctx);
      const adapter = await LocalFSAdapter.create(root, { ripgrepPath: null });
      const result = await runTransaction(
        {
          adapter,
          gate: new WriteGate(),
          vaultRoot: adapter.root,
          stateDir: path.join(adapter.root, '_brainstem'),
        },
        [{ op: 'write', path: `${a}/planted.md`, content: 'x\n' }],
        {},
      );
      expect(result.applied).toBe(false);
      expect(result.results[0]?.error).toMatch(/^INVALID_PATH: /);
      expect(await fs.readdir(path.join(root, '_brainstem'))).toEqual(['instructions.md']);
    });

    describe('the short name of a hidden folder', () => {
      let hidden: string | null;
      beforeEach(async () => {
        await fs.mkdir(path.join(root, '.obsidian'));
        await fs.writeFile(path.join(root, '.obsidian', 'app.json'), '{"needle":true}\n');
        hidden = await findAlias(root, '.obsidian', 'OBSIDI');
      });

      it('read and list through it are refused', async (ctx) => {
        // Windows may give a dot folder no short name; then this single case has nothing to test.
        if (hidden === null) ctx.skip('no short name for the hidden folder on this volume');
        const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
        expect(await code(vault.read(`${hidden}/app.json`))).toBe('INVALID_PATH');
        expect(await code(vault.list(hidden as string))).toBe('INVALID_PATH');
      });
    });
  },
);

async function sortedNames(dir: string): Promise<string[]> {
  return (await fs.readdir(dir)).sort();
}

describe('the reserved folder named in another letter case on disk', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-case-'));
    await fs.mkdir(path.join(root, '_Brainstem'));
    await fs.writeFile(path.join(root, '_Brainstem', 'secret.md'), 'hidden needle\n');
    await fs.writeFile(path.join(root, '_Brainstem', 'data.json'), '{"needle":1}\n');
    await fs.mkdir(path.join(root, 'notes'));
    await fs.writeFile(path.join(root, 'notes', 'a.md'), 'ordinary needle\n');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('the listing, recursive or not, has neither the folder nor anything under it', async () => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    for (const depth of [1, 10]) {
      const paths = (await vault.list('', { depth })).map((e) => e.path.toLowerCase());
      expect(paths.filter((p) => p.startsWith('_brainstem'))).toEqual([]);
      expect(paths).toContain(depth === 1 ? 'notes' : 'notes/a.md');
    }
  });

  it('read refuses it in either spelling', async () => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    expect(await code(vault.read('_Brainstem/secret.md'))).toBe('INVALID_PATH');
    expect(await code(vault.read('_brainstem/secret.md'))).toBe('INVALID_PATH');
  });

  it('write refuses it and the folder holds what it did', async () => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    const before = await sortedNames(path.join(root, '_Brainstem'));
    expect(await code(vault.write('_Brainstem/x.md', 'x\n'))).toBe('INVALID_PATH');
    expect(await sortedNames(path.join(root, '_Brainstem'))).toEqual(before);
  });

  it.each(ENGINES)('search ($name) over the whole vault finds only notes/a.md', async (engine) => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
    expect((await vault.search('needle')).map((m) => m.path)).toEqual(['notes/a.md']);
  });

  it('an index built over this vault has no entry under the folder', async () => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    const index = await FrontmatterIndex.build(vault);
    const paths = index.all().map((e) => e.path);
    expect(paths).toEqual(['notes/a.md']);
  });
});

describe.each(ENGINES)('links into the reserved or a hidden folder ($name engine)', (engine) => {
  let root: string;
  let vault: LocalFSAdapter;
  const link = async (target: string, at: string) =>
    fs.symlink(path.join(root, target), path.join(root, at), 'junction');
  const exists = (p: string) =>
    fs.lstat(path.join(root, p)).then(
      () => true,
      () => false,
    );

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-links-')));
    await fs.mkdir(path.join(root, '_brainstem'));
    await fs.writeFile(path.join(root, '_brainstem', 'instructions.md'), RESERVED_TEXT);
    await fs.mkdir(path.join(root, '.obsidian'));
    await fs.writeFile(path.join(root, '.obsidian', 'app.json'), '{"needle":true}\n');
    vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
    await vault.write('notes/a.md', 'ordinary needle\n');
    await vault.write('plain/b.md', 'plain needle\n');
    await link('_brainstem', 'notes/alias');
    await link('.obsidian', 'notes/cfg');
    await link('_brainstem', 'top-alias');
    await link('plain', 'notes/ok');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const cases: [string, string, string][] = [
    ['notes/alias', 'instructions.md', '_brainstem'],
    ['notes/cfg', 'app.json', '.obsidian'],
    ['top-alias', 'instructions.md', '_brainstem'],
  ];

  describe.each(cases)('through %s', (lnk, file, targetDir) => {
    const target = () => path.join(root, targetDir);
    let before: string[];
    beforeEach(async () => {
      before = await sortedNames(target());
    });
    afterEach(async () => {
      expect(await sortedNames(target())).toEqual(before);
    });

    it('read, write, append, edit and the binary write are refused', async () => {
      expect(await code(vault.read(`${lnk}/${file}`))).toBe('INVALID_PATH');
      expect(await code(vault.write(`${lnk}/planted.md`, 'x\n'))).toBe('INVALID_PATH');
      expect(await code(vault.append(`${lnk}/${file}`, 'more\n'))).toBe('INVALID_PATH');
      expect(await code(vault.edit(`${lnk}/${file}`, [{ find: 'needle', replace: 'x' }]))).toBe(
        'INVALID_PATH',
      );
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(await code(vault.writeBinary(`${lnk}/p.png`, png, 'image/png'))).toBe('INVALID_PATH');
    });

    it('move out of and into it is refused', async () => {
      expect(await code(vault.move(`${lnk}/${file}`, 'notes/out.md'))).toBe('INVALID_PATH');
      expect(await code(vault.move('notes/a.md', `${lnk}/moved.md`))).toBe('INVALID_PATH');
      expect(await exists('notes/a.md')).toBe(true);
      expect(await exists('notes/out.md')).toBe(false);
    });

    it('delete of a file behind it is refused and nothing reaches .trash', async () => {
      expect(await code(vault.softDelete(`${lnk}/${file}`, true))).toBe('INVALID_PATH');
      expect(await exists('.trash')).toBe(false);
    });

    it('exists and hashOf do not report the file', async () => {
      expect(await code(vault.exists(`${lnk}/${file}`))).toBe('INVALID_PATH');
      expect(await code(vault.hashOf(`${lnk}/${file}`))).toBe('INVALID_PATH');
    });

    it('list with the link as base and search with it as pathPrefix are refused', async () => {
      expect(await code(vault.list(lnk))).toBe('INVALID_PATH');
      expect(await code(vault.search('needle', { pathPrefix: lnk }))).toBe('INVALID_PATH');
    });
  });

  it('deleting the link itself is refused and the link stays', async () => {
    expect(await code(vault.softDelete('notes/alias', true))).toBe('INVALID_PATH');
    expect(await exists('notes/alias')).toBe(true);
  });

  // A file link needs a privilege on Windows; the folder-link cases above cover that platform.
  it.skipIf(process.platform === 'win32')('a file link to a reserved file is refused', async () => {
    await fs.symlink(
      path.join(root, '_brainstem', 'instructions.md'),
      path.join(root, 'notes', 't.md'),
    );
    expect(await code(vault.read('notes/t.md'))).toBe('INVALID_PATH');
  });

  describe('search with named paths', () => {
    const found = async (paths: string[]) =>
      (await vault.search('needle', { paths })).map((m) => m.path).sort();

    it('drops a path that leads through a link into the reserved folder', async () => {
      await fs.writeFile(path.join(root, '_brainstem', 'n.md'), 'reserved needle\n');
      expect(await found(['notes/alias/n.md', 'notes/a.md'])).toEqual(['notes/a.md']);
      expect(await found(['notes/cfg/app.json', 'notes/a.md'])).toEqual(['notes/a.md']);
    });

    // A file link needs a privilege on Windows; the folder-link cases cover that platform.
    it.skipIf(process.platform === 'win32')('drops a link to a reserved file', async () => {
      await fs.writeFile(path.join(root, '_brainstem', 'n.md'), 'reserved needle\n');
      await fs.symlink(path.join(root, '_brainstem', 'n.md'), path.join(root, 'notes', 't.md'));
      expect(await found(['notes/t.md', 'notes/a.md'])).toEqual(['notes/a.md']);
    });

    it('keeps a path through a link to an ordinary folder', async () => {
      expect(await found(['notes/ok/b.md'])).toEqual(['notes/ok/b.md']);
    });

    it('with only refused entries finds nothing, not a whole-vault walk', async () => {
      expect(await found(['notes/alias/instructions.md', 'notes/cfg/app.json'])).toEqual([]);
    });
  });

  it('.trash as a link to a hidden folder refuses the delete and the note stays', async () => {
    await link('.obsidian', '.trash');
    const before = await sortedNames(path.join(root, '.obsidian'));
    expect(await code(vault.softDelete('notes/a.md', true))).toBe('INVALID_PATH');
    expect(await exists('notes/a.md')).toBe(true);
    expect(await sortedNames(path.join(root, '.obsidian'))).toEqual(before);
  });

  describe('what still works', () => {
    it('reads and writes through a link to an ordinary folder', async () => {
      expect((await vault.read('notes/ok/b.md')).body).toContain('plain needle');
      await vault.write('notes/ok/new.md', 'new\n');
      expect(await exists('plain/new.md')).toBe(true);
    });

    it('deleting moves the note to .trash/notes/a.md', async () => {
      await vault.softDelete('notes/a.md', true);
      expect(await exists('.trash/notes/a.md')).toBe(true);
      expect(await exists('notes/a.md')).toBe(false);
    });

    it('.trash as a link to an ordinary folder still receives the note', async () => {
      await fs.mkdir(path.join(root, 'plain-trash'));
      await link('plain-trash', '.trash');
      await vault.softDelete('notes/a.md', true);
      expect(await exists('plain-trash/notes/a.md')).toBe(true);
    });

    it('.trash as a link to the reserved folder refuses the delete', async () => {
      await link('_brainstem', '.trash');
      const before = await sortedNames(path.join(root, '_brainstem'));
      expect(await code(vault.softDelete('notes/a.md', true))).toBe('INVALID_PATH');
      expect(await exists('notes/a.md')).toBe(true);
      expect(await sortedNames(path.join(root, '_brainstem'))).toEqual(before);
    });

    it('a search over the whole vault finds the two ordinary notes only', async () => {
      const paths = (await vault.search('needle')).map((m) => m.path).sort();
      expect(paths).toEqual(['notes/a.md', 'plain/b.md']);
    });
  });
});

describe('a vault inside folders that are themselves reserved or hidden names', () => {
  let outer: string;

  beforeEach(async () => {
    outer = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-parent-'));
  });

  afterEach(async () => {
    await fs.rm(outer, { recursive: true, force: true });
  });

  it('reads and writes normally: the policy looks inside the vault, not at where it is', async () => {
    const root = path.join(outer, '.hidden-parent', '_brainstem', 'vault');
    await fs.mkdir(root, { recursive: true });
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
    await vault.write('notes/a.md', 'ordinary\n');
    expect((await vault.read('notes/a.md')).body).toContain('ordinary');
    expect((await vault.list('', { depth: 10 })).map((e) => e.path)).toContain('notes/a.md');
  });
});

describe.each(ENGINES)('a link that leads to the vault root ($name engine)', (engine) => {
  let root: string;
  let vault: LocalFSAdapter;
  const exists = (p: string) =>
    fs.lstat(path.join(root, p)).then(
      () => true,
      () => false,
    );

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-rootlink-')));
    await fs.mkdir(path.join(root, '_brainstem'));
    await fs.writeFile(path.join(root, '_brainstem', 'instructions.md'), RESERVED_TEXT);
    vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
    await vault.write('notes/a.md', 'ordinary needle\n');
    // A relative link on POSIX; a junction on Windows needs an absolute target.
    await fs.symlink(
      process.platform === 'win32' ? root : '..',
      path.join(root, 'notes', 'up'),
      'junction',
    );
    await fs.symlink(root, path.join(root, 'notes', 'loop'), 'junction');
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  describe.each(['notes/up', 'notes/loop'])('through %s, with _brainstem present', (lnk) => {
    it('list and search with the link as base are refused', async () => {
      expect(await code(vault.list(lnk, { depth: 3 }))).toBe('INVALID_PATH');
      expect(await code(vault.search('needle', { pathPrefix: lnk }))).toBe('INVALID_PATH');
    });

    it('read, exists and hashOf of the reserved file behind it are refused', async () => {
      expect(await code(vault.read(`${lnk}/_brainstem/instructions.md`))).toBe('INVALID_PATH');
      expect(await code(vault.exists(`${lnk}/_brainstem/instructions.md`))).toBe('INVALID_PATH');
      expect(await code(vault.hashOf(`${lnk}/_brainstem/instructions.md`))).toBe('INVALID_PATH');
    });
  });

  describe('with _brainstem absent', () => {
    beforeEach(async () => {
      await fs.rm(path.join(root, '_brainstem'), { recursive: true });
    });

    it('write, move into and delete into the root are refused and create nothing', async () => {
      expect(await code(vault.write('notes/up/_brainstem/instructions.md', 'x\n'))).toBe(
        'INVALID_PATH',
      );
      expect(await code(vault.move('notes/a.md', 'notes/up/_brainstem/x.md'))).toBe('INVALID_PATH');
      expect(await exists('notes/a.md')).toBe(true);
      expect(await exists('_brainstem')).toBe(false);
    });

    it('a .trash link to the root refuses the delete of a nested note', async () => {
      await vault.write('notes/_brainstem/instructions.md', 'nested\n');
      await fs.mkdir(path.join(root, '.trash'));
      await fs.symlink(root, path.join(root, '.trash', 'notes'), 'junction');
      expect(await code(vault.softDelete('notes/_brainstem/instructions.md', true))).toBe(
        'INVALID_PATH',
      );
      expect(await exists('notes/_brainstem/instructions.md')).toBe(true);
      expect(await exists('_brainstem')).toBe(false);
    });
  });

  it('an ordinary place reached through the root link still works', async () => {
    expect((await vault.read('notes/up/notes/a.md')).body).toContain('ordinary needle');
    const names = (await vault.list('notes/up/notes')).map((e) => e.path);
    expect(names).toContain('notes/up/notes/a.md');
  });

  it('deleting the link itself is refused and the link stays', async () => {
    expect(await code(vault.softDelete('notes/up', true))).toBe('INVALID_PATH');
    expect(await exists('notes/up')).toBe(true);
  });

  it('ordinary writes into new folders and deletes into a new .trash still work', async () => {
    await vault.write('fresh/deep/new.md', 'new\n');
    expect(await exists('fresh/deep/new.md')).toBe(true);
    await vault.softDelete('fresh/deep/new.md', true);
    expect(await exists('.trash/fresh/deep/new.md')).toBe(true);
  });
});

describe.each(ENGINES)(
  'the reserved folder recognised by identity, not by name ($name engine)',
  (engine) => {
    let root: string;
    const realId = async (abs: string) => {
      const st = await fs.stat(abs, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    };
    /** Answers the reserved folder's identity for `mirror` as well, the way a disk that hides the
     *  host's real names would (a Linux process over a Windows disk typing `_BRAIN~1`). */
    const mirrorIsReserved = (ino: bigint | null) => async (abs: string) => {
      if (abs === path.join(root, 'mirror') || abs === path.join(root, '_brainstem')) {
        const id = await realId(path.join(root, '_brainstem'));
        return ino === null ? id : { dev: id.dev, ino };
      }
      return realId(abs);
    };
    const exists = (p: string) =>
      fs.lstat(path.join(root, p)).then(
        () => true,
        () => false,
      );

    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-identity-')));
      await fs.mkdir(path.join(root, '_brainstem'));
      await fs.writeFile(path.join(root, '_brainstem', 'instructions.md'), RESERVED_TEXT);
      await fs.mkdir(path.join(root, 'mirror'));
      await fs.writeFile(path.join(root, 'mirror', 'secret.md'), 'mirror needle\n');
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it('a folder with the reserved folder identity is refused by every operation', async () => {
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        identityOf: mirrorIsReserved(null),
      });
      expect(await code(vault.read('mirror/secret.md'))).toBe('INVALID_PATH');
      expect(await code(vault.write('mirror/new.md', 'x\n'))).toBe('INVALID_PATH');
      expect(await code(vault.list('mirror'))).toBe('INVALID_PATH');
      expect(await code(vault.search('needle', { pathPrefix: 'mirror' }))).toBe('INVALID_PATH');
      expect(await exists('mirror/new.md')).toBe(false);
    });

    it('a file number of 0 is no identity: nothing is refused', async () => {
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        identityOf: mirrorIsReserved(0n),
      });
      expect((await vault.read('mirror/secret.md')).body).toContain('mirror needle');
      await vault.write('mirror/new.md', 'x\n');
      expect(await exists('mirror/new.md')).toBe(true);
    });

    it('a disk that gives every folder the same number does not lock the vault', async () => {
      const same = async (abs: string) => {
        const st = await fs.stat(abs, { bigint: true });
        return { dev: st.dev, ino: 7n };
      };
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        identityOf: same,
      });
      expect((await vault.read('mirror/secret.md')).body).toContain('mirror needle');
      await vault.write('mirror/new.md', 'x\n');
      expect(await exists('mirror/new.md')).toBe(true);
    });

    it('without a fake, an ordinary folder is not mistaken for the reserved one', async () => {
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
      expect((await vault.read('mirror/secret.md')).body).toContain('mirror needle');
    });
  },
);

describe.each(ENGINES)(
  'link chains, dangling links and a link inside the trash ($name engine)',
  (engine) => {
    let root: string;
    let vault: LocalFSAdapter;
    const exists = (p: string) =>
      fs.lstat(path.join(root, p)).then(
        () => true,
        () => false,
      );

    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-chain-')));
      await fs.mkdir(path.join(root, '_brainstem'));
      await fs.writeFile(path.join(root, '_brainstem', 'instructions.md'), RESERVED_TEXT);
      vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
      await vault.write('notes/a.md', 'ordinary needle\n');
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it('a chain of links that ends in the reserved folder is refused for read and write', async () => {
      await fs.symlink(path.join(root, '_brainstem'), path.join(root, 'notes', 'c2'), 'junction');
      await fs.symlink(path.join(root, 'notes', 'c2'), path.join(root, 'notes', 'c1'), 'junction');
      const before = await sortedNames(path.join(root, '_brainstem'));
      expect(await code(vault.read('notes/c1/instructions.md'))).toBe('INVALID_PATH');
      expect(await code(vault.write('notes/c1/planted.md', 'x\n'))).toBe('INVALID_PATH');
      expect(await sortedNames(path.join(root, '_brainstem'))).toEqual(before);
    });

    // A file link needs a privilege on Windows; the folder-link cases cover that platform.
    it.skipIf(process.platform === 'win32')(
      'a dangling file link into the reserved folder leaves it as it was',
      async () => {
        await fs.symlink(path.join('..', '_brainstem', 'new.md'), path.join(root, 'notes', 'd.md'));
        const before = await sortedNames(path.join(root, '_brainstem'));
        await codeOrResolved(vault.write('notes/d.md', 'x\n'));
        expect(await sortedNames(path.join(root, '_brainstem'))).toEqual(before);
      },
    );

    it('a link inside the trash that leads to the reserved folder refuses the delete', async () => {
      await fs.mkdir(path.join(root, '.trash'));
      await fs.symlink(
        path.join(root, '_brainstem'),
        path.join(root, '.trash', 'notes'),
        'junction',
      );
      const before = await sortedNames(path.join(root, '_brainstem'));
      expect(await code(vault.softDelete('notes/a.md', true))).toBe('INVALID_PATH');
      expect(await exists('notes/a.md')).toBe(true);
      expect(await sortedNames(path.join(root, '_brainstem'))).toEqual(before);
    });
  },
);

describe.each(ENGINES)(
  'a name that opens an entry but is not in its folder listing ($name engine)',
  (engine) => {
    let root: string;
    const exists = (p: string) =>
      fs.lstat(path.join(root, p)).then(
        () => true,
        () => false,
      );
    /** The real listing, minus the names in `hide` (what a disk that keeps short names shows). */
    const listingWithout =
      (hide: string[], calls: string[] = []) =>
      async (absDir: string) => {
        calls.push(absDir);
        return (await fs.readdir(absDir)).filter((n) => !hide.includes(n));
      };

    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-listing-')));
      await fs.mkdir(path.join(root, 'notes'));
      await fs.writeFile(path.join(root, 'notes', 'a.md'), 'ordinary needle\n');
      await fs.mkdir(path.join(root, 'LONGFO~1'));
      await fs.writeFile(path.join(root, 'LONGFO~1', 'x.md'), 'folder needle\n');
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    it('refuses a short-name component the listing hides, for every operation', async () => {
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: listingWithout(['LONGFO~1']),
      });
      expect(await code(vault.read('LONGFO~1/x.md'))).toBe('INVALID_PATH');
      expect(await code(vault.write('LONGFO~1/new.md', 'x\n'))).toBe('INVALID_PATH');
      expect(await code(vault.list('LONGFO~1'))).toBe('INVALID_PATH');
      expect(await code(vault.search('needle', { pathPrefix: 'LONGFO~1' }))).toBe('INVALID_PATH');
      expect(await exists('LONGFO~1/new.md')).toBe(false);
    });

    it('refuses a hidden last component too (the file itself)', async () => {
      await fs.writeFile(path.join(root, 'notes', 'SECRET~1.MD'), 'secret\n');
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: listingWithout(['SECRET~1.MD']),
      });
      expect(await code(vault.read('notes/SECRET~1.MD'))).toBe('INVALID_PATH');
      expect(await code(vault.exists('notes/SECRET~1.MD'))).toBe('INVALID_PATH');
    });

    it('a real name that merely looks like a short name works when it is listed', async () => {
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
      expect((await vault.read('LONGFO~1/x.md')).body).toContain('folder needle');
      await vault.write('LONGFO~1/new.md', 'x\n');
      expect(await exists('LONGFO~1/new.md')).toBe(true);
      expect((await vault.list('LONGFO~1')).map((e) => e.path)).toContain('LONGFO~1/x.md');
      expect((await vault.search('needle', { pathPrefix: 'LONGFO~1' })).length).toBeGreaterThan(0);
    });

    it('ordinary names with a tilde write, read, list, search, move and delete', async () => {
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
      await vault.write('back~up/notes~2.md', 'tilde needle\n');
      await vault.write('a~1.md', 'one needle\n');
      await vault.write('x~y/long name with ~1 in it.md', 'long needle\n');
      expect((await vault.read('back~up/notes~2.md')).body).toContain('tilde needle');
      expect((await vault.read('a~1.md')).body).toContain('one needle');
      expect((await vault.read('x~y/long name with ~1 in it.md')).body).toContain('long needle');
      expect((await vault.list('back~up')).map((e) => e.path)).toEqual(['back~up/notes~2.md']);
      expect((await vault.search('needle', { pathPrefix: 'x~y' })).length).toBe(1);
      await vault.move('a~1.md', 'back~up/a~1.md');
      expect(await exists('back~up/a~1.md')).toBe(true);
      await vault.softDelete('back~up/notes~2.md', true);
      expect(await exists('.trash/back~up/notes~2.md')).toBe(true);
    });

    it('a listing that fails refuses an existing short-name component, and only that', async () => {
      const failing = path.join(root, 'notes');
      await fs.writeFile(path.join(root, 'notes', 'b~1.md'), 'tilde\n');
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: async (absDir) => {
          if (absDir === failing) throw new Error('listing failed');
          return fs.readdir(absDir);
        },
      });
      expect(await code(vault.read('notes/b~1.md'))).toBe('INVALID_PATH');
      expect((await vault.read('notes/a.md')).body).toContain('ordinary needle');
      // A component that does not exist is no alias, whatever the listing does.
      await vault.write('notes/new~1.md', 'x\n');
    });

    it('asks for a listing only for an existing component of the 8.3 shape', async () => {
      await fs.writeFile(path.join(root, 'notes', 'b~x.md'), 'x\n');
      await fs.writeFile(path.join(root, 'notes', 'a-long-name-with~1-inside.md'), 'x\n');
      await fs.writeFile(path.join(root, 'notes', 'a~1.md'), 'x\n');
      const calls: string[] = [];
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: listingWithout([], calls),
      });
      await vault.read('notes/b~x.md'); // a tilde but no digit
      await vault.read('notes/a-long-name-with~1-inside.md'); // longer than 12
      await vault.read('notes/a.md');
      await vault.list('notes');
      expect(calls).toEqual([]);
      await vault.read('notes/a~1.md');
      expect(calls).toEqual([path.join(root, 'notes')]);
    });

    it('compares names without regard to letter case', async () => {
      await fs.writeFile(path.join(root, 'notes', 'a~1.md'), 'x\n');
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: async (absDir) =>
          (await fs.readdir(absDir)).map((n) => (n === 'a~1.md' ? 'A~1.MD' : n)),
      });
      expect((await vault.read('notes/a~1.md')).body).toContain('x');
    });

    it('refuses a short name followed by dots or spaces that the host would strip', async () => {
      // Windows cannot create such a name, and there the host strips it anyway.
      if (process.platform === 'win32') return;
      await fs.mkdir(path.join(root, 'LONGFO~1.....'));
      await fs.writeFile(path.join(root, 'LONGFO~1.....', 'y.md'), 'y\n');
      const vault = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: listingWithout(['LONGFO~1.....']),
      });
      expect(await code(vault.read('LONGFO~1...../y.md'))).toBe('INVALID_PATH');
    });

    it('refuses a link whose target is a short name the listing hides', async () => {
      await fs.symlink(path.join(root, 'LONGFO~1'), path.join(root, 'notes', 'lnk'), 'junction');
      const hidden = await LocalFSAdapter.create(root, {
        ripgrepPath: engine.ripgrepPath,
        listNames: listingWithout(['LONGFO~1']),
      });
      expect(await code(hidden.read('notes/lnk/x.md'))).toBe('INVALID_PATH');
      expect(await code(hidden.write('notes/lnk/new.md', 'x\n'))).toBe('INVALID_PATH');
      expect(await code(hidden.list('notes/lnk'))).toBe('INVALID_PATH');
      expect(await code(hidden.search('needle', { pathPrefix: 'notes/lnk' }))).toBe('INVALID_PATH');
      expect(await exists('LONGFO~1/new.md')).toBe(false);
      const plain = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
      expect((await plain.read('notes/lnk/x.md')).body).toContain('folder needle');
    });

    // A file link needs a privilege on Windows.
    it.skipIf(process.platform === 'win32')(
      'refuses a file link to a hidden short name',
      async () => {
        await fs.writeFile(path.join(root, 'notes', 'SECRE~1.MD'), 'secret\n');
        await fs.symlink(
          path.join(root, 'notes', 'SECRE~1.MD'),
          path.join(root, 'notes', 'flnk.md'),
        );
        const hidden = await LocalFSAdapter.create(root, {
          ripgrepPath: engine.ripgrepPath,
          listNames: listingWithout(['SECRE~1.MD']),
        });
        expect(await code(hidden.read('notes/flnk.md'))).toBe('INVALID_PATH');
        const plain = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
        expect((await plain.read('notes/flnk.md')).body).toContain('secret');
      },
    );

    // No seam exists for lstat, and none is added: a folder that cannot be searched makes the
    // entry impossible to examine, which must not read as "not an alias".
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'an entry that cannot be examined is reported, not passed',
      async () => {
        await fs.mkdir(path.join(root, 'locked'));
        await fs.writeFile(path.join(root, 'locked', 't~1.md'), 'x\n');
        await fs.chmod(path.join(root, 'locked'), 0o000);
        try {
          const vault = await LocalFSAdapter.create(root, { ripgrepPath: engine.ripgrepPath });
          expect(await code(vault.read('locked/t~1.md'))).toBe('IO');
        } finally {
          await fs.chmod(path.join(root, 'locked'), 0o700);
        }
      },
    );
    describe('the remembered listing', () => {
      it('asks once for 200 reads in one folder', async () => {
        await fs.writeFile(path.join(root, 'notes', 'a~1.md'), 'x\n');
        const calls: string[] = [];
        const vault = await LocalFSAdapter.create(root, {
          ripgrepPath: engine.ripgrepPath,
          listNames: listingWithout([], calls),
        });
        for (let i = 0; i < 200; i++) await vault.read('notes/a~1.md');
        expect(calls.length).toBe(1);
      });

      it('a note created later reads normally', async () => {
        await fs.writeFile(path.join(root, 'notes', 'a~1.md'), 'x\n');
        const vault = await LocalFSAdapter.create(root, {
          ripgrepPath: engine.ripgrepPath,
          listNames: listingWithout([]),
        });
        await vault.read('notes/a~1.md');
        await vault.write('notes/c~1.md', 'later\n');
        expect((await vault.read('notes/c~1.md')).body).toContain('later');
      });

      it('a name missing from the remembered listing is listed again before it is refused', async () => {
        await fs.writeFile(path.join(root, 'notes', 'a~1.md'), 'x\n');
        await fs.writeFile(path.join(root, 'notes', 'b~1.md'), 'x\n');
        const calls: string[] = [];
        const vault = await LocalFSAdapter.create(root, {
          ripgrepPath: engine.ripgrepPath,
          listNames: listingWithout(['b~1.md'], calls),
        });
        await vault.read('notes/a~1.md');
        expect(calls.length).toBe(1);
        expect(await code(vault.read('notes/b~1.md'))).toBe('INVALID_PATH');
        expect(calls.length).toBe(2);
      });

      it('remembers at most 64 folders, dropping the oldest', async () => {
        for (let i = 0; i < 65; i++) {
          await fs.mkdir(path.join(root, `d${i}`));
          await fs.writeFile(path.join(root, `d${i}`, 'x~1.md'), 'x\n');
        }
        const calls: string[] = [];
        const vault = await LocalFSAdapter.create(root, {
          ripgrepPath: engine.ripgrepPath,
          listNames: listingWithout([], calls),
        });
        for (let i = 0; i < 65; i++) await vault.read(`d${i}/x~1.md`);
        expect(calls.length).toBe(65);
        await vault.read('d64/x~1.md');
        expect(calls.length).toBe(65);
        await vault.read('d0/x~1.md');
        expect(calls.length).toBe(66);
      });
    });
  },
);

describe.skipIf(process.platform !== 'win32')(
  'Windows short names of hidden and long names',
  () => {
    let root: string;

    beforeEach(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-shortname-'));
      await fs.mkdir(path.join(root, '.obsidian'));
      await fs.writeFile(path.join(root, '.obsidian', 'app.json'), '{"needle":true}\n');
      await fs.mkdir(path.join(root, 'notes'));
      await fs.writeFile(path.join(root, 'notes', '.secret.md'), 'hidden needle\n');
      await fs.mkdir(path.join(root, 'Long Folder Name'));
      await fs.writeFile(path.join(root, 'Long Folder Name', 'x.md'), 'long needle\n');
    });

    afterEach(async () => {
      await fs.rm(root, { recursive: true, force: true });
    });

    /** The alias, or a skip (a failure on CI: a volume without short names proves nothing there). */
    function needed(alias: string | null, ctx: { skip: (note?: string) => never }): string {
      if (alias === null) {
        if (process.env.CI) throw new Error('this volume keeps no 8.3 short names');
        ctx.skip('this volume keeps no 8.3 short names, so there is no alias');
      }
      return alias as string;
    }

    it('a hidden folder typed by its short name is refused', async (ctx) => {
      const a = needed(await findAlias(root, '.obsidian', 'OBSIDI'), ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.read(`${a}/app.json`))).toBe('INVALID_PATH');
      expect(await code(vault.write(`${a}/new.json`, '{}\n'))).toBe('INVALID_PATH');
      expect(await code(vault.list(a))).toBe('INVALID_PATH');
      expect(await fs.readdir(path.join(root, '.obsidian'))).toEqual(['app.json']);
    });

    it('a hidden file typed by its short name is refused and not reported', async (ctx) => {
      const real = await fs.stat(path.join(root, 'notes', '.secret.md'), { bigint: true });
      let alias: string | null = null;
      for (let n = 1; n <= 9 && alias === null; n++) {
        const candidate = `SECRET~${n}.MD`;
        try {
          const st = await fs.stat(path.join(root, 'notes', candidate), { bigint: true });
          if (st.dev === real.dev && st.ino === real.ino) alias = candidate;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
      }
      const a = needed(alias, ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.read(`notes/${a}`))).toBe('INVALID_PATH');
      expect(await code(vault.exists(`notes/${a}`))).toBe('INVALID_PATH');
    });

    it('the short name of an ordinary long folder is refused; its real name works', async (ctx) => {
      const a = needed(await findAlias(root, 'Long Folder Name', 'LONGFO'), ctx);
      const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
      expect(await code(vault.read(`${a}/x.md`))).toBe('INVALID_PATH');
      expect((await vault.read('Long Folder Name/x.md')).body).toContain('long needle');
    });
  },
);
