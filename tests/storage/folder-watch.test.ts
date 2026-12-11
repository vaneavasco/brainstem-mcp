import { spawnSync } from 'node:child_process';
import { type BigIntStats, type Dirent, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type TestContext, vi } from 'vitest';
import {
  type DirWatchHandle,
  FolderWatcher,
  type FolderWatcherOptions,
  isWatchIgnoredPath,
  WATCH_RESUMED_CODE,
  type WatchDir,
} from '../../src/storage/folder-watch.ts';
import { testView } from '../../src/storage/folder-watch-testing.ts';
import type { ChangeEvent } from '../../src/storage/types.ts';
import { proveWatching, skipWithoutFreeWatches } from '../helpers/watch-ready.ts';
import { invariantViolations, type WatchCounts } from './folder-watch-invariants.ts';

let root: string;
const watchers: FolderWatcher[] = [];
/** The fake watch's counts of each watcher `start()` made, for the invariants' leak check. */
const watchCounts = new WeakMap<FolderWatcher, WatchCounts>();

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'folder-watch-')));
});

afterEach(async () => {
  const open = watchers.splice(0);
  try {
    // Every scenario ends by checking the invariants listed at `Folder` in folder-watch.ts, on
    // each watcher it left open, once that watcher is idle.
    for (const w of open) {
      if (testView(w).closed) continue;
      const idle = await Promise.race([
        FolderWatcher.prototype.whenIdle.call(w).then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 5_000)),
      ]);
      expect(idle, 'the watcher became idle after the test').toBe(true);
      expect(invariantViolations(w, watchCounts.get(w))).toEqual([]);
    }
  } finally {
    for (const w of open) w.close();
  }
  await fs.rm(root, { recursive: true, force: true });
  // Where the root-moving tests park the vault folder or a replaced subfolder.
  await fs.rm(`${root}-away`, { recursive: true, force: true });
  await fs.rm(`${root}-stage`, { recursive: true, force: true });
});

const write = async (rel: string, text = 'x') => {
  const abs = path.join(root, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, text);
};

interface Fake {
  watcher: FolderWatcher;
  events: ChangeEvent[];
  errors: unknown[];
  /** Listener per watched folder, keyed by vault-relative path ('' = root). */
  listeners: Map<string, (type: string, name: string | null) => void>;
  closed: Set<string>;
  handleErrors: Map<string, (error: unknown) => void>;
  /** Watches opened, per folder (a failed attempt does not count). */
  opens: Map<string, number>;
  /** Attempts to open a watch, per folder, failed ones included. */
  attempts: Map<string, number>;
  /** Watches closed, per folder. */
  closes: Map<string, number>;
  /** Raises an OS event on a folder's watch. `type` defaults to `'change'`: before the watcher
   *  told the two types apart, every event took the route a `'change'` event takes now, so the
   *  default keeps each older test meaning what it meant. */
  fire: (folder: string, name: string | null, type?: 'rename' | 'change') => void;
}

function start(extra: Partial<FolderWatcherOptions> = {}, failFor: string[] = []): Fake {
  const events: ChangeEvent[] = [];
  const errors: unknown[] = [];
  const listeners = new Map<string, (type: string, name: string | null) => void>();
  const closed = new Set<string>();
  const handleErrors = new Map<string, (error: unknown) => void>();
  const opens = new Map<string, number>();
  const attempts = new Map<string, number>();
  const closes = new Map<string, number>();
  const watchDir: WatchDir = (absDir, listener) => {
    const rel = path.relative(root, absDir).split(path.sep).join('/');
    attempts.set(rel, (attempts.get(rel) ?? 0) + 1);
    if (failFor.includes(rel)) {
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    }
    opens.set(rel, (opens.get(rel) ?? 0) + 1);
    listeners.set(rel, listener);
    const handle: DirWatchHandle = {
      on: (_event, l) => {
        handleErrors.set(rel, l);
      },
      close: () => {
        closed.add(rel);
        closes.set(rel, (closes.get(rel) ?? 0) + 1);
      },
    };
    return handle;
  };
  const watcher = new FolderWatcher({
    root,
    onChange: (e) => events.push(e),
    onError: (e) => errors.push(e),
    watchDir,
    coalesceMs: 10,
    // A test that sets the retry period gets its first retry after a lost vault folder at that
    // period too, unless it sets that delay itself.
    ...(extra.retryMs === undefined ? {} : { firstRetryMs: extra.retryMs }),
    ...extra,
  });
  watchers.push(watcher);
  // Each time a fake-watch scenario waits for the watcher to be idle, the invariants listed at
  // `Folder` in folder-watch.ts are checked as well.
  // A wait raced against a timeout (`idleWithin`, the file's `afterEach`) uses the unwrapped
  // `FolderWatcher.prototype.whenIdle`, so a check never runs after its test has moved on.
  watchCounts.set(watcher, { opens, closes });
  const whenIdle = watcher.whenIdle.bind(watcher);
  watcher.whenIdle = async () => {
    await whenIdle();
    if (!testView(watcher).closed) {
      expect(invariantViolations(watcher, { opens, closes })).toEqual([]);
    }
  };
  const fire = (folder: string, name: string | null, type: 'rename' | 'change' = 'change') => {
    const l = listeners.get(folder);
    if (!l) throw new Error(`no watch on "${folder}"`);
    l(type, name);
  };
  return {
    watcher,
    events,
    errors,
    listeners,
    closed,
    handleErrors,
    opens,
    attempts,
    closes,
    fire,
  };
}

const sorted = (events: ChangeEvent[]) =>
  events.map((e) => `${e.type} ${e.path}`).sort((a, b) => a.localeCompare(b));

/** Spies on `readdir`: each listing of the folder `rel` asks `decide`, and when it gives an error
 *  the listing's entries throw it when asked what they are (`isFile`). */
function throwingEntries(rel: string, decide: () => Error | null) {
  const abs = path.join(root, ...rel.split('/'));
  const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
  return vi.spyOn(fs, 'readdir').mockImplementation((async (p: unknown, ...rest: unknown[]) => {
    const entries = (await real(p, ...rest)) as Dirent[];
    if (path.resolve(String(p)) !== abs) return entries;
    const error = decide();
    if (!error) return entries;
    return entries.map((entry) =>
      Object.assign(Object.create(entry), {
        isFile: () => {
          throw error;
        },
      }),
    );
  }) as never);
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  expect(cond()).toBe(true);
}

/** A link to a folder, on all three systems (a junction on Windows). */
const linkDir = (target: string, at: string) =>
  fs.symlink(path.join(root, target), path.join(root, at), 'junction');

/** Whether this machine lets a test make a link to a folder (creating one can need a privilege
 *  the machine does not grant). Tried in a scratch folder of its own, outside the vault. */
async function canLink(): Promise<boolean> {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-watch-link-'));
  try {
    await fs.mkdir(path.join(scratch, 'target'));
    await fs.symlink(path.join(scratch, 'target'), path.join(scratch, 'link'), 'junction');
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw e;
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/** Records every `readdir` and `lstat` of a path at or below the vault path, as `op rel` ('' is
 *  the vault path itself), until `restore()`. */
function recordLooks(): { list: () => string[]; restore: () => void } {
  const looks: string[] = [];
  const note = (op: string, p: unknown) => {
    const rel = path.relative(root, path.resolve(String(p)));
    if (!rel.startsWith('..') && !path.isAbsolute(rel))
      looks.push(`${op} ${rel.split(path.sep).join('/')}`);
  };
  const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
  const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
  const spies = [
    vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      note('readdir', p);
      return realReaddir(p, ...rest);
    }) as never),
    vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      note('lstat', p);
      return realLstat(p, ...rest);
    }) as never),
  ];
  return {
    list: () => [...looks],
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/** The watcher's "watching again, changes may have been missed" report. */
const isResumed = (e: unknown) => (e as NodeJS.ErrnoException).code === WATCH_RESUMED_CODE;

/** Moves the vault folder away (`${root}-away`) and returns a function that moves it back. */
async function moveRootAway(): Promise<() => Promise<void>> {
  await fs.rename(root, `${root}-away`);
  let back = false;
  return async () => {
    if (back) return;
    back = true;
    await fs.rename(`${root}-away`, root);
  };
}

/** Rejects like `lstat` does on a transient I/O error. */
const ioError = () => Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }));

/** Holds the first `fs.<method>` call whose path ends in `name` until `release()`; the call then
 *  goes on to the real function. `reached` resolves once a call is being held. */
function gateFs(method: 'readdir' | 'lstat', name: string) {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  let signal: () => void = () => {};
  const reached = new Promise<void>((r) => {
    signal = r;
  });
  const real = fs[method].bind(fs) as (...a: unknown[]) => Promise<unknown>;
  let used = false;
  const spy = vi.spyOn(fs, method).mockImplementation(((p: string, ...rest: unknown[]) => {
    if (used || path.basename(String(p)) !== name) return real(p, ...rest);
    used = true;
    signal();
    return held.then(() => real(p, ...rest));
  }) as never);
  /** `reached`, bounded: a gate nobody walks into fails the test with a clear message. */
  const waitReached = async (ms = 5_000): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        reached,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`no ${method} of "${name}" reached the gate`)),
            ms,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { reached, waitReached, release, spy };
}

describe('isWatchIgnoredPath', () => {
  it('ignores hidden segments and the reserved root folder only', () => {
    expect(isWatchIgnoredPath('.obsidian/x.md')).toBe(true);
    expect(isWatchIgnoredPath('a/.hidden.md')).toBe(true);
    expect(isWatchIgnoredPath('_brainstem/x.json')).toBe(true);
    expect(isWatchIgnoredPath('_Brainstem/x.md')).toBe(true);
    expect(isWatchIgnoredPath('sub/_brainstem/x.md')).toBe(false);
    expect(isWatchIgnoredPath('notes/a.md')).toBe(false);
  });
});

describe('FolderWatcher (events, fake watches)', () => {
  it('emits nothing for the initial contents and counts the folders', async () => {
    await write('a.md');
    await write('notes/b.md');
    await write('notes/deep/c.md');
    const f = start();
    await f.watcher.ready;
    await f.watcher.whenIdle();
    expect(f.events).toEqual([]);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 0 });
  });

  it('reports create, update and delete at the root and in a subfolder', async () => {
    await write('notes/seed.md');
    const f = start();
    await f.watcher.ready;
    await write('a.md');
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    await write('a.md', 'longer');
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    await fs.rm(path.join(root, 'a.md'));
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    await write('notes/n.md');
    f.fire('notes', 'n.md');
    await f.watcher.whenIdle();
    await write('notes/n.md', 'longer');
    f.fire('notes', 'n.md');
    await f.watcher.whenIdle();
    await fs.rm(path.join(root, 'notes', 'n.md'));
    f.fire('notes', 'n.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([
      { type: 'create', path: 'a.md' },
      { type: 'update', path: 'a.md' },
      { type: 'delete', path: 'a.md' },
      { type: 'create', path: 'notes/n.md' },
      { type: 'update', path: 'notes/n.md' },
      { type: 'delete', path: 'notes/n.md' },
    ]);
  });

  it('coalesces twenty events for one known file into one update', async () => {
    await write('a.md');
    const f = start({ coalesceMs: 50 });
    await f.watcher.ready;
    await write('a.md', 'changed');
    for (let i = 0; i < 20; i++) f.fire('', 'a.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'update', path: 'a.md' }]);
  });

  it('reports one update when a temp file is renamed over a note', async () => {
    await write('a.md', 'old');
    const f = start();
    await f.watcher.ready;
    await write('.a.md.tmp', 'new');
    f.fire('', '.a.md.tmp');
    await fs.rename(path.join(root, '.a.md.tmp'), path.join(root, 'a.md'));
    f.fire('', '.a.md.tmp');
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'update', path: 'a.md' }]);
  });

  it('reports every file of a tree moved in, and later changes inside it', async () => {
    const f = start();
    await f.watcher.ready;
    const stage = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-watch-stage-'));
    try {
      await fs.mkdir(path.join(stage, 'in', 'sub', 'deep'), { recursive: true });
      await fs.writeFile(path.join(stage, 'in', 'sub', 'deep', 'x.md'), 'x');
      await fs.writeFile(path.join(stage, 'in', 'y.md'), 'y');
      await fs.cp(path.join(stage, 'in'), path.join(root, 'in'), { recursive: true });
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
    f.fire('', 'in');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create in/sub/deep/x.md', 'create in/y.md']);
    expect(f.watcher.stats().folders).toBe(4);
    f.events.length = 0;
    await write('in/sub/deep/x.md', 'changed');
    f.fire('in/sub/deep', 'x.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'update', path: 'in/sub/deep/x.md' }]);
  });

  it('reports a renamed folder as deletes and creates, and closes the old watches', async () => {
    await write('old/a.md');
    await write('old/sub/b.md');
    const f = start();
    await f.watcher.ready;
    await fs.rename(path.join(root, 'old'), path.join(root, 'new'));
    f.fire('', 'old');
    f.fire('', 'new');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual([
      'create new/a.md',
      'create new/sub/b.md',
      'delete old/a.md',
      'delete old/sub/b.md',
    ]);
    expect(f.closed.has('old')).toBe(true);
    expect(f.closed.has('old/sub')).toBe(true);
    expect(f.watcher.stats().folders).toBe(3);
  });

  it('reports a removed folder as deletes for all its files', async () => {
    await write('gone/a.md');
    await write('gone/sub/b.md');
    const f = start();
    await f.watcher.ready;
    expect(f.watcher.stats().folders).toBe(3);
    await fs.rm(path.join(root, 'gone'), { recursive: true });
    f.fire('', 'gone');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['delete gone/a.md', 'delete gone/sub/b.md']);
    expect(f.watcher.stats().folders).toBe(1);
    expect(f.closed.has('gone')).toBe(true);
    expect(f.closed.has('gone/sub')).toBe(true);
  });

  it('tells a case-only rename apart: delete the old name, create the new one', async () => {
    await write('Note.md');
    const f = start();
    await f.watcher.ready;
    await fs.rename(path.join(root, 'Note.md'), path.join(root, 'note.tmp'));
    await fs.rename(path.join(root, 'note.tmp'), path.join(root, 'note.md'));
    f.fire('', 'Note.md');
    f.fire('', 'note.md');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create note.md', 'delete Note.md']);
  });

  it('a known file renamed with only its old name in a rename event: delete the old, create the new', async () => {
    await write('a.md');
    const f = start();
    await f.watcher.ready;
    await fs.rename(path.join(root, 'a.md'), path.join(root, 'b.md'));
    f.fire('', 'a.md', 'rename');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create b.md', 'delete a.md']);
  });

  it('a case-only rename with only the old name in a rename event: delete it, create the new one', async () => {
    await write('Note.md');
    const f = start();
    await f.watcher.ready;
    // Through a temporary name: a disk that ignores letter case may refuse a case-only rename.
    await fs.rename(path.join(root, 'Note.md'), path.join(root, 'note.tmp'));
    await fs.rename(path.join(root, 'note.tmp'), path.join(root, 'note.md'));
    // On a disk that ignores case `Note.md` still answers `lstat`; the listing has the real name.
    f.fire('', 'Note.md', 'rename');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create note.md', 'delete Note.md']);
  });

  it('a change event for a known file is handled without a listing; a rename event in the batch lists', async () => {
    await write('a.md');
    const f = start();
    await f.watcher.ready;
    let listings = 0;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) listings += 1;
      return real(p, ...rest);
    }) as never);
    try {
      await write('a.md', 'a longer text');
      f.fire('', 'a.md', 'change');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'update', path: 'a.md' }]);
      expect(listings).toBe(0);
      f.events.length = 0;
      f.fire('', 'a.md', 'change');
      f.fire('', 'a.md', 'rename');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'update', path: 'a.md' }]);
      expect(listings).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('never reports or enters hidden or reserved entries', async () => {
    await write('seed.md');
    await write('.obsidian/app.json');
    await write('_brainstem/x.json');
    const f = start();
    await f.watcher.ready;
    expect(f.watcher.stats().folders).toBe(1);
    await write('.obsidian/b.json');
    await write('.hidden.md');
    await write('_brainstem/y.json');
    await write('_Brainstem/x.md');
    f.fire('', '.obsidian');
    f.fire('', '.hidden.md');
    f.fire('', '_brainstem');
    f.fire('', '_Brainstem');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([]);
    expect(f.watcher.stats().folders).toBe(1);
    // The name is reserved at the root only.
    await write('sub/_brainstem/x.md');
    f.fire('', 'sub');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'sub/_brainstem/x.md' }]);
  });

  it('does not track links, and an event naming one emits nothing', async () => {
    await write('real/a.md');
    await write('_brainstem/x.json');
    await linkDir('real', 'lnk');
    await linkDir('_brainstem', 'sneaky');
    const f = start();
    await f.watcher.ready;
    expect(f.watcher.stats().folders).toBe(2);
    f.fire('', 'lnk');
    f.fire('', 'sneaky');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([]);
    expect(f.errors).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('ignores a FIFO in the vault', async (ctx) => {
    await write('a.md');
    const made = spawnSync('mkfifo', [path.join(root, 'pipe.md')]);
    if (made.status !== 0) ctx.skip();
    const f = start();
    await f.watcher.ready;
    f.fire('', 'pipe.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([]);
    const events: ChangeEvent[] = [];
    const p = new FolderWatcher({ root, pollMs: 20, onChange: (e) => events.push(e) });
    watchers.push(p);
    await p.ready;
    // A pass that ran past the FIFO still sees a later file.
    await write('b.md');
    await waitFor(() => events.some((e) => e.type === 'create' && e.path === 'b.md'));
    expect(events.some((e) => e.path === 'pipe.md')).toBe(false);
  });

  it('picks up a folder that replaces a same-named file, and the reverse', async () => {
    await write('X');
    await write('Y/old.md');
    const f = start();
    await f.watcher.ready;
    await fs.rm(path.join(root, 'X'));
    await write('X/a.md');
    f.fire('', 'X');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create X/a.md', 'delete X']);
    expect(f.listeners.has('X')).toBe(true);
    expect(f.watcher.stats().folders).toBe(3);
    f.events.length = 0;
    await fs.rm(path.join(root, 'Y'), { recursive: true });
    await write('Y');
    f.fire('', 'Y');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create Y', 'delete Y/old.md']);
    expect(f.closed.has('Y')).toBe(true);
    expect(f.watcher.stats().folders).toBe(2);
  });

  it('reports a throwing onChange through onError and goes on with the rest of the batch', async () => {
    await write('a.md');
    await write('b.md');
    const seen: ChangeEvent[] = [];
    const f = start({
      onChange: (e) => {
        seen.push(e);
        if (seen.length === 1) throw new Error('callback boom');
      },
    });
    await f.watcher.ready;
    await write('a.md', 'changed');
    await write('b.md', 'changed');
    f.fire('', 'a.md');
    f.fire('', 'b.md');
    await f.watcher.whenIdle();
    expect(seen.map((e) => e.path)).toEqual(['a.md', 'b.md']);
    expect(f.errors).toHaveLength(1);
    expect((f.errors[0] as Error).message).toBe('callback boom');
    await write('a.md', 'changed again');
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    expect(seen).toHaveLength(3);
  });

  it('swallows a throwing onError: there is nowhere left to report it', async () => {
    await write('a.md');
    const seen: ChangeEvent[] = [];
    const f = start({
      onChange: (e) => {
        seen.push(e);
        throw new Error('callback boom');
      },
      onError: () => {
        throw new Error('error callback boom');
      },
    });
    await f.watcher.ready;
    await write('a.md', 'changed');
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    await write('a.md', 'changed again');
    f.fire('', 'a.md');
    await f.watcher.whenIdle();
    expect(seen).toHaveLength(2);
  });

  it('does not watch a listed folder that was swapped for a link before the re-check', async (ctx) => {
    // Decided before the spy exists: inside the mock a skip would be caught as a listing failure.
    if (!(await canLink())) ctx.skip();
    await write('other/leak.md');
    const f = start();
    await f.watcher.ready;
    await write('X/inner.md');
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      p: string,
      ...rest: unknown[]
    ) => {
      if (path.basename(String(p)) === 'X') {
        await fs.rm(p, { recursive: true });
        await linkDir('other', 'X');
      }
      return real(p, ...rest);
    }) as never);
    try {
      f.fire('', 'X');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(f.events).toEqual([]);
    expect(f.closed.has('X')).toBe(true);
    expect(f.watcher.stats().folders).toBe(2);
    f.fire('', 'X');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([]);
  });

  it('sends the without-a-file-name notice even when the listing fails', async () => {
    const f = start();
    await f.watcher.ready;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        path.resolve(String(p)) === root
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : real(p, ...rest)) as never);
    try {
      f.fire('', null);
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(f.errors).toHaveLength(2);
    expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('EACCES');
    expect((f.errors[1] as Error).message).toMatch(/without a file name/);
  });

  it('reports an unreadable name again after the path was deleted and came back', async () => {
    await write('b.md');
    const f = start();
    await f.watcher.ready;
    let deny = true;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        deny && path.basename(String(p)) === 'b.md'
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : real(p, ...rest)) as never);
    try {
      f.fire('', 'b.md');
      await f.watcher.whenIdle();
      f.fire('', 'b.md');
      await f.watcher.whenIdle();
      expect(f.errors).toHaveLength(1);
      deny = false;
      await fs.rm(path.join(root, 'b.md'));
      f.fire('', 'b.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'delete', path: 'b.md' }]);
      await write('b.md');
      f.fire('', null); // lists the folder: the new b.md is created and known
      await f.watcher.whenIdle();
      const before = f.errors.length;
      deny = true;
      f.fire('', 'b.md');
      await f.watcher.whenIdle();
      expect(f.errors).toHaveLength(before + 1);
      expect((f.errors.at(-1) as NodeJS.ErrnoException).code).toBe('EACCES');
    } finally {
      spy.mockRestore();
    }
  });

  it('a known folder swapped for a link is dropped, not listed through the link (events)', async (ctx) => {
    await write('X/old.md');
    await write('other/leak.md');
    const f = start();
    await f.watcher.ready;
    await fs.rm(path.join(root, 'X'), { recursive: true });
    try {
      await linkDir('other', 'X');
    } catch (e) {
      // Creating a link can need a privilege the machine does not grant.
      if ((e as NodeJS.ErrnoException).code === 'EPERM') ctx.skip();
      throw e;
    }
    f.fire('X', 'new.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'delete', path: 'X/old.md' }]);
    expect(f.closed.has('X')).toBe(true);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
  });

  it('an event for a known name in a folder swapped for a link reports nothing from the target', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('X/old.md', 'old');
    // Same name in the link's target, with a different size and time.
    await write('other/old.md', 'a different and longer text');
    const past = new Date('2001-02-03T04:05:06Z');
    await fs.utimes(path.join(root, 'other', 'old.md'), past, past);
    const f = start();
    await f.watcher.ready;
    await fs.rm(path.join(root, 'X'), { recursive: true });
    await linkDir('other', 'X');
    f.fire('X', 'old.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'delete', path: 'X/old.md' }]);
    expect(f.errors).toEqual([]);
    expect(f.closed.has('X')).toBe(true);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
  });

  it('a handle error on a folder swapped for a link removes the folder, not counts it failed', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('X/old.md');
    await write('other/leak.md');
    const f = start();
    await f.watcher.ready;
    await fs.rm(path.join(root, 'X'), { recursive: true });
    await linkDir('other', 'X');
    f.handleErrors.get('X')?.(new Error('watch broke'));
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'delete', path: 'X/old.md' }]);
    expect(f.errors).toEqual([]);
    expect(f.closed.has('X')).toBe(true);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
  });

  it('a known folder swapped for a link is dropped, not listed through the link (polling)', async (ctx) => {
    // Decided before the spy exists: inside the mock a skip would be caught as a listing failure.
    if (!(await canLink())) ctx.skip();
    await write('X/old.md');
    await write('other/leak.md');
    const events: ChangeEvent[] = [];
    const watcher = new FolderWatcher({ root, pollMs: 20, onChange: (e) => events.push(e) });
    watchers.push(watcher);
    await watcher.ready;
    // Swap X after the root's listing of the pass but before X's own: the stale root listing
    // still names X as a folder, and X's `readdir` then follows the link.
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    let swapped = false;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      p: string,
      ...rest: unknown[]
    ) => {
      const result = await real(p, ...rest);
      if (!swapped && path.resolve(String(p)) === root) {
        swapped = true;
        await fs.rm(path.join(root, 'X'), { recursive: true });
        await linkDir('other', 'X');
      }
      return result;
    }) as never);
    try {
      await waitFor(() => events.some((e) => e.type === 'delete' && e.path === 'X/old.md'));
      await watcher.whenIdle();
      expect(events).toEqual([{ type: 'delete', path: 'X/old.md' }]);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 0 });
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  it('discards a listing it cannot confirm; the folder stays watched, counts as failed, is retried', async () => {
    await write('K/old.md');
    const f = start();
    await f.watcher.ready;
    let deny = true;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        deny && ['K', 'N'].includes(path.basename(String(p)))
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : real(p, ...rest)) as never);
    try {
      // A known folder: its listing is not used, nothing is deleted, it counts as failed.
      await write('K/new.md');
      f.fire('K', 'new.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(1);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
      // A new folder: recorded with nothing in it, watched, counted as failed.
      await write('N/a.md');
      f.fire('', 'N');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(2);
      expect(f.listeners.has('N')).toBe(true);
      expect(f.closed.has('N')).toBe(false);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 2 });
      // Still unconfirmable: tried again, reported no more.
      f.fire('K', 'new.md');
      f.fire('N', 'a.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(2);
      deny = false;
      // K by its own event (the retry timer, 30 s by default, does not run in this test); its
      // recovery is reported, as a tick's would be.
      f.fire('K', 'new.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'K/new.md' }]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 1 });
      expect(f.errors).toHaveLength(3);
      expect(isResumed(f.errors[2])).toBe(true);
      // The parent's listing does not retry N; N's own next event does.
      await write('tick.md');
      f.fire('', 'tick.md');
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create K/new.md', 'create tick.md']);
      f.fire('N', 'a.md');
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create K/new.md', 'create N/a.md', 'create tick.md']);
      expect(f.errors).toHaveLength(4);
      expect(isResumed(f.errors[3])).toBe(true);
      expect(f.closed.has('N')).toBe(false);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('a transient error on a folder confirmation in the scan leaves it watched and failed (events)', async () => {
    await write('N/a.md');
    await write('N/b.md');
    await write('N/deep/c.md');
    await write('S/s.md');
    // Events mode looks at N twice in the scan: its identity before the watch is opened, then the
    // confirmation after its listing. The second one fails.
    let seenN = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.basename(String(p)) === 'N') {
        seenN += 1;
        if (seenN === 2) return ioError();
      }
      return real(p, ...rest);
    }) as never);
    try {
      const f = start();
      await f.watcher.ready;
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 1 });
      expect(f.errors).toHaveLength(1);
      expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('EIO');
      expect(f.listeners.has('N')).toBe(true);
      expect(f.listeners.has('N/deep')).toBe(false);
      // The sibling is unaffected.
      await write('S/t.md');
      f.fire('S', 't.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'S/t.md' }]);
      f.events.length = 0;
      // N's own next event lists it: what was there all along is reported now.
      f.fire('N', 'a.md');
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create N/a.md', 'create N/b.md', 'create N/deep/c.md']);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 4, failed: 0 });
      expect(f.closed.has('N')).toBe(false);
      // Its failure was reported, so its recovery is too.
      expect(f.errors).toHaveLength(2);
      expect(isResumed(f.errors[1])).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('a transient error on a folder confirmation in the scan counts as failed until the next pass (polling)', async () => {
    await write('N/a.md');
    await write('N/b.md');
    await write('N/deep/c.md');
    await write('S/s.md');
    let denied = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (denied === 0 && path.basename(String(p)) === 'N') {
        denied += 1;
        return ioError();
      }
      return real(p, ...rest);
    }) as never);
    try {
      const events: ChangeEvent[] = [];
      const errors: unknown[] = [];
      const watcher = new FolderWatcher({
        root,
        pollMs: 50,
        onChange: (e) => events.push(e),
        onError: (e) => errors.push(e),
      });
      watchers.push(watcher);
      await watcher.ready;
      // Read before the first pass can run: the pass timer is armed only once the scan is done.
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 3, failed: 1 });
      expect(errors).toHaveLength(1);
      expect((errors[0] as NodeJS.ErrnoException).code).toBe('EIO');
      await write('S/t.md');
      const want = ['create N/a.md', 'create N/b.md', 'create N/deep/c.md', 'create S/t.md'];
      await waitFor(() => sorted(events).length >= want.length);
      await watcher.whenIdle();
      expect(sorted(events)).toEqual(want);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 4, failed: 0 });
      // The pass that confirmed N's listing reported it back, once.
      expect(errors.map((e) => (e as NodeJS.ErrnoException).code)).toEqual([
        'EIO',
        WATCH_RESUMED_CODE,
      ]);
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  it('discards a listing it cannot confirm in a polling pass, and recovers (polling)', async () => {
    await write('K/old.md');
    const events: ChangeEvent[] = [];
    const errors: unknown[] = [];
    const watcher = new FolderWatcher({
      root,
      pollMs: 20,
      onChange: (e) => events.push(e),
      onError: (e) => errors.push(e),
    });
    watchers.push(watcher);
    await watcher.ready;
    let deny = true;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        deny && path.basename(String(p)) === 'K'
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : real(p, ...rest)) as never);
    try {
      await write('K/new.md');
      await waitFor(() => errors.length === 1);
      await write('tick.md'); // a later pass ran over the unconfirmed folder
      await waitFor(() => events.some((e) => e.path === 'tick.md'));
      expect(events.filter((e) => e.path.startsWith('K/'))).toEqual([]);
      expect(errors).toHaveLength(1);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 1 });
      deny = false;
      await waitFor(() => events.some((e) => e.type === 'create' && e.path === 'K/new.md'));
      await watcher.whenIdle();
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 0 });
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  it('forgets the failure of a file that was never recorded once it is no longer listed', async () => {
    await write('u.md');
    const events: ChangeEvent[] = [];
    const errors: unknown[] = [];
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        path.basename(String(p)) === 'u.md'
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : real(p, ...rest)) as never);
    try {
      const watcher = new FolderWatcher({
        root,
        pollMs: 20,
        onChange: (e) => events.push(e),
        onError: (e) => errors.push(e),
      });
      watchers.push(watcher);
      await watcher.ready;
      expect(errors).toHaveLength(1);
      await fs.rm(path.join(root, 'u.md'));
      await write('tick.md');
      await waitFor(() => events.some((e) => e.path === 'tick.md'));
      await write('u.md'); // unreadable again
      await waitFor(() => errors.length === 2);
      expect(events.some((e) => e.path === 'u.md')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  it('reports a reconcile that keeps failing for one folder once, and again after a pass succeeded', async () => {
    await write('K/old.md');
    await write('S/s.md');
    let failing = false;
    let failedCalls = 0;
    let okCalls = 0;
    // While `failing`, a pass throws as it brings `K` in line: the entries of its listing throw
    // when asked what they are (the one kind of disk answer that reaches past the reads' own error
    // handling, into the pass).
    const spy = throwingEntries('K', () => {
      if (!failing) okCalls += 1;
      else failedCalls += 1;
      return failing ? new Error('reconcile broke') : null;
    });
    try {
      const errors: unknown[] = [];
      const watcher = new FolderWatcher({
        root,
        pollMs: 20,
        onChange: () => {},
        onError: (e) => errors.push(e),
      });
      watchers.push(watcher);
      await watcher.ready;
      failing = true;
      await waitFor(() => failedCalls >= 5);
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe('reconcile broke');
      const okBefore = okCalls;
      failing = false;
      await waitFor(() => okCalls > okBefore);
      const failedBefore = failedCalls;
      failing = true;
      await waitFor(() => failedCalls >= failedBefore + 5);
      // The pass that got through reported K back; the next failure is reported again.
      expect(errors).toHaveLength(3);
      expect(isResumed(errors[1])).toBe(true);
      expect((errors[2] as Error).message).toBe('reconcile broke');
    } finally {
      spy.mockRestore();
    }
  }, 15_000);

  it('close() during the initial scan leaves no open handle and reports nothing', async () => {
    await write('sub/a.md');
    const gate = gateFs('readdir', 'sub');
    try {
      const f = start();
      await gate.waitReached();
      f.watcher.close();
      gate.release();
      await f.watcher.ready;
      expect([...f.closed].sort()).toEqual([...f.listeners.keys()].sort());
      expect(f.closed.has('sub')).toBe(true);
      expect(f.events).toEqual([]);
      expect(f.errors).toEqual([]);
      expect(f.watcher.stats().folders).toBe(0);
    } finally {
      gate.release();
      gate.spy.mockRestore();
    }
  });

  it('close() while a flush is running reports nothing afterwards', async () => {
    await write('a.md');
    const f = start();
    await f.watcher.ready;
    const gate = gateFs('lstat', 'a.md');
    try {
      await write('a.md', 'changed');
      f.fire('', 'a.md');
      await gate.waitReached();
      f.watcher.close();
      gate.release();
      await f.watcher.whenIdle();
      expect(f.closed.has('')).toBe(true);
      expect(f.events).toEqual([]);
      expect(f.errors).toEqual([]);
    } finally {
      gate.release();
      gate.spy.mockRestore();
    }
  });

  it('a burst of rename events during a slow listing waits for it: one flush job at a time', async () => {
    for (let i = 0; i <= 9; i++) await write(`n${i}.md`, 'one');
    const f = start({ retryMs: 3_600_000 });
    await f.watcher.ready;
    const flushArmed = (w: FolderWatcher) => testView(w).flushArmed;
    // The first listing of the vault folder is held open until the burst is over.
    let rootListings = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let reached: () => void = () => {};
    const isHeld = new Promise<void>((r) => {
      reached = r;
    });
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.resolve(String(p)) !== root) return real(p, ...rest);
      rootListings += 1;
      if (rootListings > 1) return real(p, ...rest);
      reached();
      return held.then(() => real(p, ...rest));
    }) as never);
    try {
      // Atomic saves: each note rewritten, one rename-type event naming it.
      await write('n0.md', 'two');
      f.fire('', 'n0.md', 'rename');
      await isHeld;
      for (let i = 1; i <= 9; i++) {
        await write(`n${i}.md`, 'two');
        f.fire('', `n${i}.md`, 'rename');
        // Queued, but no second flush is set up while the first one runs.
        expect(flushArmed(f.watcher)).toBe(false);
      }
      release();
      await f.watcher.whenIdle();
    } finally {
      release();
      spy.mockRestore();
    }
    // The held listing, then one for everything queued meanwhile.
    expect(rootListings).toBe(2);
    expect(sorted(f.events)).toEqual(
      Array.from({ length: 10 }, (_, i) => `update n${i}.md`).sort((a, b) => a.localeCompare(b)),
    );
  });

  it('an event that arrives while a flush is running is handled by the next flush', async () => {
    await write('a.md');
    await write('b.md');
    const f = start();
    await f.watcher.ready;
    const gate = gateFs('lstat', 'a.md');
    try {
      await write('a.md', 'changed');
      f.fire('', 'a.md');
      await gate.waitReached();
      await write('b.md', 'changed');
      f.fire('', 'b.md');
      gate.release();
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['update a.md', 'update b.md']);
    } finally {
      gate.release();
      gate.spy.mockRestore();
    }
  });

  it('handles a change without a file name by listing, then reports it once', async () => {
    const f = start();
    await f.watcher.ready;
    await write('late.md');
    f.fire('', null);
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'late.md' }]);
    expect(f.errors).toHaveLength(1);
    expect(String((f.errors[0] as Error).message)).toMatch(/without a file name/);
  });

  it('keeps a folder whose watch cannot be attached, and counts it as failed', async () => {
    await write('ok/a.md');
    await write('bad/b.md');
    const f = start({}, ['bad']);
    await f.watcher.ready;
    expect(f.errors).toHaveLength(1);
    expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('ENOSPC');
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 1 });
    await write('ok/c.md');
    f.fire('ok', 'c.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'ok/c.md' }]);
  });

  it('on a handle error: reports it while the folder exists, removes the subtree when gone', async () => {
    await write('keep/a.md');
    await write('lose/b.md');
    const f = start();
    await f.watcher.ready;
    f.handleErrors.get('keep')?.(new Error('boom'));
    await f.watcher.whenIdle();
    expect(f.errors).toHaveLength(1);
    expect(f.watcher.stats().failed).toBe(1);
    expect(f.closed.has('keep')).toBe(true);
    await fs.rm(path.join(root, 'lose'), { recursive: true });
    f.handleErrors.get('lose')?.(new Error('gone'));
    await f.watcher.whenIdle();
    expect(f.errors).toHaveLength(1);
    expect(f.events).toEqual([{ type: 'delete', path: 'lose/b.md' }]);
    expect(f.watcher.stats().folders).toBe(2);
  });

  it('handles an event named like the folder itself after the folder was removed', async () => {
    await write('proj/a.md');
    const f = start();
    await f.watcher.ready;
    await fs.rm(path.join(root, 'proj'), { recursive: true });
    f.fire('proj', 'proj');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'delete', path: 'proj/a.md' }]);
    expect(f.errors).toEqual([]);
    expect(f.watcher.stats().folders).toBe(1);
  });

  it('an lstat error on one queued name leaves the others to be reported, and is reported once', async () => {
    await write('a.md');
    await write('b.md');
    await write('c.md');
    const f = start();
    await f.watcher.ready;
    const real = fs.lstat.bind(fs);
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        path.basename(String(p)) === 'b.md'
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : (real as (...a: unknown[]) => Promise<unknown>)(p, ...rest)) as typeof fs.lstat);
    try {
      await write('a.md', 'changed');
      await write('c.md', 'changed');
      for (const n of ['a.md', 'b.md', 'c.md']) f.fire('', n);
      await f.watcher.whenIdle();
      f.fire('', 'b.md');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(sorted(f.events)).toEqual(['update a.md', 'update c.md']);
    expect(f.errors).toHaveLength(1);
    expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('EACCES');
  });

  it('closes every handle on close() and emits nothing afterwards', async () => {
    await write('a/b.md');
    const f = start();
    await f.watcher.ready;
    const fire = f.listeners.get('a');
    await write('a/c.md');
    f.watcher.close();
    f.watcher.close();
    expect([...f.closed].sort()).toEqual(['', 'a']);
    fire?.('rename', 'c.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([]);
    expect(f.errors).toEqual([]);
  });
});

describe('FolderWatcher (lost root, retries, replaced folders)', () => {
  const retryArmed = (w: FolderWatcher) => testView(w).retryArmed;
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  /** `retryMs` for a test that fires every retry tick itself (`tick`): longer than any test runs,
   *  so the timer never fires on its own and no poll has to catch a state between two ticks. */
  const BY_HAND = 3_600_000;
  /** Fires the armed retry timer now, as if its delay had passed (what its callback runs, not a
   *  tick of the test's own), and waits until that tick has finished. */
  const tick = async (w: FolderWatcher): Promise<void> => {
    const view = testView(w);
    // No timer armed: the watcher has no tick due, and the test must not invent one.
    expect(view.retryArmed).toBe(true);
    view.fireRetry();
    await w.whenIdle();
  };
  /** A folder's count of ticks that found its reopened watch alive (`held` of a `back` watch;
   *  0 in every other watch state). */
  const heldOf = (w: FolderWatcher, rel: string) => {
    const watch = testView(w).folders.get(rel)?.watch;
    return watch === undefined ? undefined : watch.kind === 'back' ? watch.held : 0;
  };
  const codes = (f: Fake) => f.errors.map((e) => (e as NodeJS.ErrnoException).code);
  /** Whether `whenIdle()` resolves within `ms`: false for a watcher that keeps itself busy. */
  const idleWithin = (w: FolderWatcher, ms = 2_000) =>
    Promise.race([
      FolderWatcher.prototype.whenIdle.call(w).then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), ms)),
    ]);
  /** Counts `fs.readdir` calls of the vault folder itself until `restore()`. */
  const countRootListings = () => {
    let n = 0;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) n += 1;
      return real(p, ...rest);
    }) as never);
    return { count: () => n, restore: () => spy.mockRestore() };
  };
  /** Makes the `bigint` `lstat` of `rel` show a new identity after every watch opened on it (the
   *  fake counts them): every confirmation after an opening finds "another" folder, which the two
   *  re-reads agree on. Real stats otherwise. */
  const identityMovesWithOpens = (f: Fake, rel: string) => {
    const abs = rel === '' ? root : path.join(root, ...rel.split('/'));
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    return vi.spyOn(fs, 'lstat').mockImplementation((async (p: unknown, ...rest: unknown[]) => {
      const st = (await real(p, ...rest)) as { ino: unknown };
      const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
      if (bigint && path.resolve(String(p)) === abs) {
        st.ino = (st.ino as bigint) + 1_000_000n * BigInt(1 + (f.opens.get(rel) ?? 0));
      }
      return st;
    }) as never);
  };

  it('a vault folder that goes away is kept, reported once, and picked up again when back', async () => {
    await write('a.md');
    await write('gone.md');
    await write('notes/b.md');
    const f = start({ retryMs: 20 });
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(1);
      expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('ENOENT');
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
      expect(f.closed.has('')).toBe(true);
      expect(f.closed.has('notes')).toBe(true);
      // Changed while it was away.
      const away = `${root}-away`;
      await fs.writeFile(path.join(away, 'new.md'), 'n');
      await fs.rm(path.join(away, 'gone.md'));
      await moveBack();
      await waitFor(() => f.watcher.stats().failed === 0);
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create new.md', 'delete gone.md']);
      expect(f.opens.get('')).toBe(2);
      expect(f.opens.get('notes')).toBe(2);
      expect(f.errors).toHaveLength(2);
      expect(isResumed(f.errors[1])).toBe(true);
      f.events.length = 0;
      await write('notes/c.md');
      f.fire('notes', 'c.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'notes/c.md' }]);
    } finally {
      await moveBack();
    }
  });

  it('a vault folder lost and back at once is resumed by the first retry, long before the period', async () => {
    await write('a.md');
    const f = start({ retryMs: BY_HAND, firstRetryMs: 30 });
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOENT']);
      expect(testView(f.watcher).retryDelay).toBe(30);
      await moveBack();
      // The period is an hour: only the first retry can find it.
      await waitFor(() => f.errors.some(isResumed));
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 0 });
      expect(retryArmed(f.watcher)).toBe(false);
    } finally {
      await moveBack();
    }
  });

  it('a vault folder still lost at the first retry is looked for at the usual period after it, reported once', async () => {
    await write('a.md');
    const f = start({ retryMs: BY_HAND, firstRetryMs: 30 });
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    let looks = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) looks += 1;
      return real(p, ...rest);
    }) as never);
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOENT']);
      const before = looks;
      await waitFor(() => looks > before); // the first retry looked
      await f.watcher.whenIdle();
      expect(testView(f.watcher).retryDelay).toBe(BY_HAND);
      await tick(f.watcher); // the next look, at the period: still gone
      expect(testView(f.watcher).retryDelay).toBe(BY_HAND);
      expect(codes(f)).toEqual(['ENOENT']);
      await moveBack();
      await tick(f.watcher);
      expect(codes(f)).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
    } finally {
      spy.mockRestore();
      await moveBack();
    }
  });

  it('close() between the loss of the vault folder and its first retry leaves no timer', async () => {
    await write('a.md');
    const f = start({ retryMs: BY_HAND, firstRetryMs: 30 });
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOENT']);
      expect(testView(f.watcher).retryDelay).toBe(30);
      f.watcher.close();
      expect(retryArmed(f.watcher)).toBe(false);
      expect(testView(f.watcher).retryDelay).toBeNull();
    } finally {
      await moveBack();
    }
  });

  /** The vault folder replaced by another directory at its path, and no event delivered (a Linux
   *  mount point: a drive mounted again over the folder an unmount left behind, which inotify(7)
   *  does not report; the real mounts are in folder-watch-mount.test.ts). */
  const replaceVaultQuietly = async (): Promise<() => Promise<void>> => {
    const moveBack = await moveRootAway();
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'other.md'), 'o');
    return async () => {
      await fs.rm(root, { recursive: true, force: true });
      await moveBack();
    };
  };

  it('a vault folder replaced with no event is noticed by the vault path check within one retry period', async () => {
    await write('a.md');
    const f = start({ retryMs: 40 });
    await f.watcher.ready;
    const restore = await replaceVaultQuietly();
    try {
      await waitFor(() => f.events.some((e) => e.path === 'other.md'));
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create other.md', 'delete a.md']);
      expect(f.opens.get('')).toBe(2);
      expect(codes(f)).toEqual([WATCH_RESUMED_CODE]);
    } finally {
      await restore();
    }
  });

  it('the vault path check of an unchanged vault folder costs one lstat and reports nothing', async () => {
    await write('a.md');
    await write('sub/b.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const view = testView(f.watcher);
    expect(view.pathCheckArmed).toBe(true);
    const calls: string[] = [];
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const rel = (p: unknown) => path.relative(root, String(p)).split(path.sep).join('/');
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      calls.push(`lstat ${rel(p)}`);
      return realLstat(p, ...rest);
    }) as never);
    const readdir = vi.spyOn(fs, 'readdir').mockImplementation(((
      p: unknown,
      ...rest: unknown[]
    ) => {
      calls.push(`readdir ${rel(p)}`);
      return realReaddir(p, ...rest);
    }) as never);
    try {
      view.firePathCheck();
      await f.watcher.whenIdle();
    } finally {
      lstat.mockRestore();
      readdir.mockRestore();
    }
    expect(calls).toEqual(['lstat ']);
    expect(f.events).toEqual([]);
    expect(f.errors).toEqual([]);
    expect(view.pathCheckArmed).toBe(true);
    expect(retryArmed(f.watcher)).toBe(false);
  });

  it('a vault path that answers gone at the vault path check loses the vault folder, as any other look does', async () => {
    await write('a.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    try {
      testView(f.watcher).firePathCheck();
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOENT']);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
      expect(f.events).toEqual([]);
    } finally {
      await moveBack();
    }
  });

  it('close() leaves no timer of the vault path check', async () => {
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    expect(testView(f.watcher).pathCheckArmed).toBe(true);
    f.watcher.close();
    expect(testView(f.watcher).pathCheckArmed).toBe(false);
  });

  it('a known file whose lstat failed, found again with no stamp to compare, is reported updated', async () => {
    await write('bad/n.md', 'one');
    const failFor: string[] = [];
    const f = start({ retryMs: BY_HAND }, failFor);
    await f.watcher.ready;
    let deny = true;
    const nAbs = path.join(root, 'bad', 'n.md');
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        deny && path.resolve(String(p)) === nAbs ? ioError() : real(p, ...rest)) as never);
    try {
      failFor.push('bad'); // its watch cannot be opened again: compared by stamps from now on
      f.handleErrors.get('bad')?.(Object.assign(new Error('broke'), { code: 'EBROKE' }));
      await f.watcher.whenIdle(); // the break's job takes no stamp of n.md, and reports it
      expect(codes(f).sort()).toEqual(['EBROKE', 'EIO']);
      await tick(f.watcher); // a stamped listing: n.md's lstat fails again, not reported again
      expect(codes(f).sort()).toEqual(['EBROKE', 'EIO']);
      expect(testView(f.watcher).folders.get('bad')?.stamps?.has('n.md')).toBe(false);
      deny = false;
      await write('bad/n.md', 'one, and changed');
      f.events.length = 0;
      await tick(f.watcher);
      expect(f.events).toEqual([{ type: 'update', path: 'bad/n.md' }]);
      await tick(f.watcher); // compared from now on: nothing changed
      expect(f.events).toEqual([{ type: 'update', path: 'bad/n.md' }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a tick whose refresh of a reopened folder throws leaves it due, and its resume follows', async () => {
    await write('a.md');
    await write('S/s.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const said = () =>
      f.errors.map((e) => (e as NodeJS.ErrnoException).code ?? (e as Error).message);
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(said()).toEqual(['ENOENT']); // every watch closed: S's too, outside an episode
      await moveBack();
      // The tick that finds the vault folder again reopens S's watch; S's refresh throws, once.
      let once = true;
      const spy = throwingEntries('S', () => {
        if (!once) return null;
        once = false;
        return new Error('pass broke');
      });
      try {
        await tick(f.watcher);
      } finally {
        spy.mockRestore();
      }
      expect(once).toBe(false);
      expect(said()).toEqual(['ENOENT', 'pass broke', WATCH_RESUMED_CODE]);
      // S is watched again, but its failure is not over: it stays due.
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
      await tick(f.watcher);
      expect(said()).toEqual(['ENOENT', 'pass broke', WATCH_RESUMED_CODE, WATCH_RESUMED_CODE]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
      expect(retryArmed(f.watcher)).toBe(false);
    } finally {
      await moveBack();
    }
  });

  it("a file whose lstat fails in a break's job is reported, and an edit after it is reported updated", async () => {
    await write('sub/a.md', 'one');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    let deny = true;
    const aAbs = path.join(root, 'sub', 'a.md');
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        deny && path.resolve(String(p)) === aAbs ? ioError() : real(p, ...rest)) as never);
    try {
      f.handleErrors.get('sub')?.(Object.assign(new Error('broke'), { code: 'EBROKE' }));
      await f.watcher.whenIdle(); // the break's job cannot take a.md's stamp
      expect(codes(f).sort()).toEqual(['EBROKE', 'EIO']);
      deny = false;
      await write('sub/a.md', 'one, and changed'); // no watch: no event
      f.events.length = 0;
      await tick(f.watcher); // reopens the watch and compares
      expect(f.events).toEqual([{ type: 'update', path: 'sub/a.md' }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('a found-again tick whose vault folder refresh throws leaves no watch open while it is lost', async () => {
    await write('a.md');
    await write('S/s.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOENT']);
      await moveBack();
      // The tick finds a directory at the vault path, opens its watch, and its refresh throws
      // (the listing's entries throw when asked what they are), before the listing is confirmed.
      let once = true;
      const spy = throwingEntries('', () => {
        if (!once) return null;
        once = false;
        return new Error('pass broke');
      });
      try {
        await tick(f.watcher); // the wrapped whenIdle checks the invariants: W4 among them
      } finally {
        spy.mockRestore();
      }
      expect(once).toBe(false);
      const view = testView(f.watcher);
      expect(view.rootLost).toBe(true);
      expect([...view.folders.values()].filter((x) => x.watch.kind === 'live')).toEqual([]);
      expect(invariantViolations(f.watcher, watchCounts.get(f.watcher))).toEqual([]);
      // The next tick finds it again.
      await tick(f.watcher);
      expect(view.rootLost).toBe(false);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    } finally {
      await moveBack();
    }
  });

  it('a vault folder found again reports once even when its watch cannot be opened yet', async () => {
    await write('a.md');
    const failFor: string[] = [];
    const f = start({ retryMs: 10 }, failFor);
    await f.watcher.ready;
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(f.errors).toHaveLength(1);
      failFor.push(''); // no OS watch to be had when it comes back
      await fs.writeFile(path.join(`${root}-away`, 'new.md'), 'n');
      await moveBack();
      await waitFor(() => f.errors.some(isResumed));
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'new.md' }]);
      expect(f.errors.filter(isResumed)).toHaveLength(1);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
    } finally {
      await moveBack();
    }
  });

  it('a vault folder that stays away is reported once and gets no watch while it is gone', async () => {
    await write('a.md');
    const f = start({ retryMs: 10 });
    await f.watcher.ready;
    let rootLstats = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) rootLstats += 1;
      return real(p, ...rest);
    }) as never);
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      expect(f.errors).toHaveLength(1);
      const attempts = sum(f.attempts);
      const seen = rootLstats;
      await waitFor(() => rootLstats >= seen + 3); // three ticks looked for the root
      await f.watcher.whenIdle();
      expect(f.errors).toHaveLength(1);
      expect(sum(f.attempts)).toBe(attempts);
      expect(f.events).toEqual([]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
    } finally {
      spy.mockRestore();
      await moveBack();
    }
  });

  it('a vault folder replaced by another is listed afresh, with new watches and one report', async () => {
    await write('a.md');
    await write('notes/b.md');
    await write('old-only/x.md');
    // The replacement is handled at once, not after the retry delay.
    const f = start({ retryMs: 60_000 });
    await f.watcher.ready;
    await fs.rename(root, `${root}-away`);
    await write('a.md');
    await write('new.md');
    await write('notes/c.md');
    f.fire('', 'new.md');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual([
      'create new.md',
      'create notes/c.md',
      'delete notes/b.md',
      'delete old-only/x.md',
    ]);
    expect(f.opens.get('')).toBe(2);
    expect(f.opens.get('notes')).toBe(2);
    expect(f.errors).toHaveLength(1);
    expect(isResumed(f.errors[0])).toBe(true);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
  });

  it.each([
    ['a known name', 'b.md'],
    ['an unknown name', 'other.md'],
  ])(
    'an event in a subfolder while the vault folder is gone deletes nothing (%s)',
    async (_l, name) => {
      await write('notes/b.md');
      const f = start();
      await f.watcher.ready;
      const moveBack = await moveRootAway();
      try {
        f.fire('notes', name);
        await f.watcher.whenIdle();
        expect(f.events).toEqual([]);
        expect(f.errors).toHaveLength(1);
        expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('ENOENT');
        expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
      } finally {
        await moveBack();
      }
    },
  );

  /** A polling watcher whose passes the test runs by hand (`testView(...).pass()`). */
  const byHandPolling = async () => {
    const errors: unknown[] = [];
    const events: ChangeEvent[] = [];
    const watcher = new FolderWatcher({
      root,
      pollMs: BY_HAND,
      onChange: (e) => events.push(e),
      onError: (e) => errors.push(e),
    });
    watchers.push(watcher);
    await watcher.ready;
    const pass = () => testView(watcher).pass();
    const codesOf = () =>
      errors.map((e) => (e as NodeJS.ErrnoException).code ?? (e as Error).message);
    return { watcher, errors, events, pass, codesOf };
  };

  it('polling: a vault folder lost and back is reported once and resumed once', async () => {
    await write('a.md');
    const p = await byHandPolling();
    const moveBack = await moveRootAway();
    try {
      await p.pass();
      await p.pass();
      expect(p.codesOf()).toEqual(['ENOENT']);
      await moveBack();
      await p.pass();
      expect(p.codesOf()).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
      await p.pass(); // nothing came back in this one
      expect(p.codesOf()).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
    } finally {
      await moveBack();
    }
  });

  it('polling: a sub-folder whose pass failed, or whose listing failed, is resumed once when it works again', async () => {
    await write('S/s.md');
    await write('T/t.md');
    const p = await byHandPolling();
    // While `failing`: S's pass throws (the entries of its listing throw when asked what they
    // are), and T's listing fails with EIO (its listing is not confirmed).
    let failing = true;
    const [sAbs, tAbs] = [path.join(root, 'S'), path.join(root, 'T')];
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      dir: unknown,
      ...rest: unknown[]
    ) => {
      const at = path.resolve(String(dir));
      if (failing && at === tAbs) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      const entries = (await real(dir, ...rest)) as Dirent[];
      if (!failing || at !== sAbs) return entries;
      return entries.map((entry) =>
        Object.assign(Object.create(entry), {
          isFile: () => {
            throw new Error('pass broke');
          },
        }),
      );
    }) as never);
    try {
      await p.pass();
      await p.pass();
      expect(p.codesOf().sort()).toEqual(['EIO', 'pass broke']);
      failing = false;
      await p.pass();
      expect(p.codesOf().sort()).toEqual(['EIO', WATCH_RESUMED_CODE, 'pass broke']);
      await p.pass(); // nothing came back in this one
      expect(p.codesOf()).toHaveLength(3);
      expect(p.watcher.stats()).toEqual({ mode: 'polling', folders: 3, failed: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it("polling: a pass that throws after a folder's listing was confirmed is reported once, goes on, and recovers", async () => {
    await write('K/k.md');
    await write('Z/z.md');
    const p = await byHandPolling();
    // K's listing confirms; bringing K in line adds its new sub-folder, whose own listing then
    // throws (its entries throw when asked what they are): a throw after K's confirmation.
    await write('K/new/n.md');
    await write('Z/z2.md');
    let failing = true;
    const spy = throwingEntries('K/new', () => (failing ? new Error('pass broke') : null));
    try {
      await p.pass();
      expect(p.codesOf()).toEqual(['pass broke']);
      expect(testView(p.watcher).folders.get('K')?.listing).toBe('current');
      expect(p.events).toEqual([{ type: 'create', path: 'Z/z2.md' }]); // the pass went on
      // The next pass gets K through (K/new is tracked now, so K's own refresh adds nothing):
      // K's resume. K/new is listed by itself in that pass and throws: its own failure, once.
      await p.pass();
      expect(p.codesOf()).toEqual(['pass broke', 'pass broke', WATCH_RESUMED_CODE]);
      await p.pass(); // still throwing: nothing new
      expect(p.codesOf()).toHaveLength(3);
      failing = false;
      p.events.length = 0;
      await p.pass();
      expect(p.events).toEqual([{ type: 'create', path: 'K/new/n.md' }]);
      expect(p.codesOf()).toEqual([
        'pass broke',
        'pass broke',
        WATCH_RESUMED_CODE,
        WATCH_RESUMED_CODE,
      ]);
      expect(p.watcher.stats()).toEqual({ mode: 'polling', folders: 4, failed: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('polling: a pass in which nothing came back reports nothing', async () => {
    await write('a.md');
    await write('S/s.md');
    const p = await byHandPolling();
    await write('S/new.md');
    await p.pass();
    await p.pass();
    expect(p.errors).toEqual([]);
  });

  it('polling: a vault folder gone for two passes deletes nothing; when back, stamps decide', async () => {
    await write('a.md', 'one');
    await write('b.md');
    // Looks at the vault path: a pass lists it, or, while it is lost, `lstat`s it first.
    let rootListings = 0;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) rootListings += 1;
      return real(p, ...rest);
    }) as never);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) rootListings += 1;
      return realLstat(p, ...rest);
    }) as never);
    const events: ChangeEvent[] = [];
    const errors: unknown[] = [];
    let moveBack: () => Promise<void> = async () => {};
    try {
      const watcher = new FolderWatcher({
        root,
        pollMs: 20,
        onChange: (e) => events.push(e),
        onError: (e) => errors.push(e),
      });
      watchers.push(watcher);
      await watcher.ready;
      moveBack = await moveRootAway();
      await waitFor(() => errors.length === 1);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 1, failed: 1 });
      const seen = rootListings;
      await waitFor(() => rootListings >= seen + 2);
      expect(events).toEqual([]);
      expect(errors).toHaveLength(1);
      const away = `${root}-away`;
      await fs.writeFile(path.join(away, 'a.md'), 'one and more');
      await fs.rm(path.join(away, 'b.md'));
      await fs.writeFile(path.join(away, 'd.md'), 'd');
      await moveBack();
      await waitFor(() => events.length >= 3);
      await watcher.whenIdle();
      expect(sorted(events)).toEqual(['create d.md', 'delete b.md', 'update a.md']);
      // The pass that found it again reported one resume.
      expect(errors).toHaveLength(2);
      expect(isResumed(errors[1])).toBe(true);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 1, failed: 0 });
    } finally {
      spy.mockRestore();
      lstatSpy.mockRestore();
      await moveBack();
    }
  }, 15_000);

  it('a folder whose watch cannot be opened is listed by the retry timer and watched once it can be', async () => {
    await write('ok/a.md');
    await write('bad/b.md');
    const failFor = ['bad'];
    const f = start({ retryMs: BY_HAND, settleTicks: 3 }, failFor);
    await f.watcher.ready;
    expect(codes(f)).toEqual(['ENOSPC']);
    await write('bad/d.md');
    await write('bad/new/c.md');
    const before = f.attempts.get('bad') ?? 0;
    for (let i = 1; i <= 3; i++) {
      await tick(f.watcher);
      expect(f.attempts.get('bad')).toBe(before + i);
    }
    // The ticks listed it all along: what is in it is known before its watch opens.
    expect(sorted(f.events)).toEqual(['create bad/d.md', 'create bad/new/c.md']);
    expect(codes(f)).toEqual(['ENOSPC']);
    failFor.length = 0;
    await tick(f.watcher);
    expect(f.opens.get('bad')).toBe(1);
    // The watch opened again counts as resumed one tick later, when it is still alive.
    expect(codes(f)).toEqual(['ENOSPC']);
    await tick(f.watcher);
    expect(codes(f)).toEqual(['ENOSPC', WATCH_RESUMED_CODE]);
    expect(heldOf(f.watcher, 'bad')).toBe(1);
    // The episode ends after the watch has held for `settleTicks` ticks: the timer stops.
    await tick(f.watcher);
    expect(retryArmed(f.watcher)).toBe(true);
    await tick(f.watcher);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(codes(f)).toEqual(['ENOSPC', WATCH_RESUMED_CODE]);
    expect(f.listeners.has('bad')).toBe(true);
    expect(f.listeners.has('bad/new')).toBe(true);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 4, failed: 0 });
    f.events.length = 0;
    await write('bad/e.md');
    f.fire('bad', 'e.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'bad/e.md' }]);
  });

  it('a folder whose watch cannot be opened is compared by stamps at every tick: edits are updates', async () => {
    await write('bad/b.md', 'one');
    await write('bad/c.md', 'two');
    const failFor = ['bad'];
    const f = start({ retryMs: BY_HAND, settleTicks: 3 }, failFor);
    await f.watcher.ready;
    expect(codes(f)).toEqual(['ENOSPC']);
    // Nothing changed: nothing reported.
    await tick(f.watcher);
    expect(f.events).toEqual([]);
    // Another size.
    await write('bad/b.md', 'one, and longer');
    await tick(f.watcher);
    expect(f.events).toEqual([{ type: 'update', path: 'bad/b.md' }]);
    f.events.length = 0;
    await tick(f.watcher);
    expect(f.events).toEqual([]);
    // The same size, a later modification time.
    const c = path.join(root, 'bad', 'c.md');
    await fs.writeFile(c, 'TWO');
    const later = new Date(Date.now() + 60_000);
    await fs.utimes(c, later, later);
    await tick(f.watcher);
    expect(f.events).toEqual([{ type: 'update', path: 'bad/c.md' }]);
    expect(codes(f)).toEqual(['ENOSPC']);
    // Edited again, then its watch opens: the tick that opens it compares what was recorded
    // first, then drops it, and no later tick looks at its files.
    f.events.length = 0;
    await write('bad/b.md', 'one, and longer still');
    failFor.length = 0;
    await tick(f.watcher); // opens it
    expect(f.opens.get('bad')).toBe(1);
    expect(f.events).toEqual([{ type: 'update', path: 'bad/b.md' }]);
    // Each known file's stamp, '' where none is kept (the folder keeps `files` and `stamps`).
    const folder = testView(f.watcher).folders.get('bad');
    const files = folder && new Map([...folder.files].map((n) => [n, folder.stamps?.get(n) ?? '']));
    expect([...(files?.values() ?? [])]).toEqual(['', '']);
    const badAbs = path.join(root, 'bad');
    let fileLstats = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.dirname(path.resolve(String(p))) === badAbs) fileLstats += 1;
      return real(p, ...rest);
    }) as never);
    try {
      await tick(f.watcher); // finds it alive
    } finally {
      spy.mockRestore();
    }
    expect(codes(f)).toEqual(['ENOSPC', WATCH_RESUMED_CODE]);
    expect(fileLstats).toBe(0);
  });

  it('stamps are dropped when the listing throws in the tick that opens the watch again', async () => {
    await write('keep/a.md', 'one');
    const failFor = ['keep'];
    const f = start({ retryMs: BY_HAND, settleTicks: 10 }, failFor);
    await f.watcher.ready;
    const keep = () => {
      const folder = testView(f.watcher).folders.get('keep');
      // `failed`: no live watch (the watch state is neither `live` nor `back`); `stamped`: stamps
      // are kept; `files`: each known file's stamp, '' where none is kept.
      return (
        folder && {
          failed: !['live', 'back'].includes(folder.watch.kind),
          stamped: folder.stamps !== null,
          files: new Map([...folder.files].map((n) => [n, folder.stamps?.get(n) ?? ''])),
        }
      );
    };
    expect(keep()?.stamped).toBe(true);
    // The tick that opens its watch again throws while it brings the folder in line, once.
    let throwOnce = true;
    const spy = throwingEntries('keep', () => {
      if (!throwOnce) return null;
      throwOnce = false;
      return new Error('reconcile broke');
    });
    failFor.length = 0;
    try {
      await tick(f.watcher);
    } finally {
      spy.mockRestore();
    }
    expect(throwOnce).toBe(false);
    // Watched again: no stamps kept, whatever happened to that listing.
    expect(keep()?.failed).toBe(false);
    expect(keep()?.stamped).toBe(false);
    expect([...(keep()?.files.values() ?? [])]).toEqual(['']);
    // A later listing of it (its own event) looks at no file of it.
    const keepAbs = path.join(root, 'keep');
    let fileLstats = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.dirname(path.resolve(String(p))) === keepAbs) fileLstats += 1;
      return real(p, ...rest);
    }) as never);
    try {
      await write('keep/b.md');
      f.fire('keep', 'b.md', 'rename');
      await f.watcher.whenIdle();
    } finally {
      lstatSpy.mockRestore();
    }
    expect(f.events).toEqual([{ type: 'create', path: 'keep/b.md' }]);
    expect(fileLstats).toBe(0);
  });

  it('a same-size edit a fraction of a millisecond later is seen by its stamp', async (ctx) => {
    await write('bad/b.md', 'one');
    const b = path.join(root, 'bad', 'b.md');
    const base = Math.floor(Date.now() / 1000) - 100;
    await fs.utimes(b, base + 0.1001, base + 0.1001);
    const st = await fs.lstat(b, { bigint: true });
    if (st.mtimeNs % 1_000_000n === 0n) {
      ctx.skip('this disk keeps whole milliseconds of a modification time, no finer');
    }
    const f = start({ retryMs: BY_HAND }, ['bad']);
    await f.watcher.ready;
    // The same size, 0.3 ms later: the same whole millisecond.
    await fs.writeFile(b, 'two');
    await fs.utimes(b, base + 0.1004, base + 0.1004);
    await tick(f.watcher);
    expect(f.events).toEqual([{ type: 'update', path: 'bad/b.md' }]);
  });

  it('a folder that loses its watch records its stamps then: an edit before the next tick is reported', async () => {
    await write('keep/a.md', 'one');
    const failFor: string[] = [];
    const f = start({ retryMs: BY_HAND, settleTicks: 3 }, failFor);
    await f.watcher.ready;
    failFor.push('keep');
    f.handleErrors.get('keep')?.(Object.assign(new Error('watch broke'), { code: 'EBROKE' }));
    await f.watcher.whenIdle();
    // Edited after the break, before any tick: the first tick, which cannot open the watch
    // again, compares against what was recorded at the break.
    await write('keep/a.md', 'one, and longer');
    await tick(f.watcher);
    expect(f.events).toEqual([{ type: 'update', path: 'keep/a.md' }]);
    await tick(f.watcher);
    expect(f.events).toHaveLength(1);
    expect(codes(f)).toEqual(['EBROKE']);
  });

  it('an edit made while a watch was broken again in its episode is reported by the tick that reopens it', async () => {
    await write('keep/a.md', 'one');
    const failFor = ['keep'];
    const f = start({ retryMs: BY_HAND, settleTicks: 10 }, failFor);
    await f.watcher.ready;
    failFor.length = 0;
    await tick(f.watcher); // opens it
    await tick(f.watcher); // finds it alive: the episode's resume is reported
    expect(codes(f)).toEqual(['ENOSPC', WATCH_RESUMED_CODE]);
    // It breaks again within the episode (silent), cannot be opened, and a note is edited.
    f.handleErrors.get('keep')?.(Object.assign(new Error('watch broke'), { code: 'EBROKE' }));
    await f.watcher.whenIdle();
    failFor.push('keep');
    await tick(f.watcher);
    await write('keep/a.md', 'one, edited while unwatched');
    failFor.length = 0;
    // No second resume can come in this episode: only the stamps can tell.
    await tick(f.watcher);
    expect(f.events).toEqual([{ type: 'update', path: 'keep/a.md' }]);
    expect(codes(f)).toEqual(['ENOSPC', WATCH_RESUMED_CODE]);
  });

  it('a folder whose watch broke gets a new watch from the retry timer', async () => {
    await write('keep/a.md');
    const f = start({ retryMs: BY_HAND, settleTicks: 3 });
    await f.watcher.ready;
    f.handleErrors.get('keep')?.(new Error('watch broke'));
    await f.watcher.whenIdle();
    expect(f.watcher.stats().failed).toBe(1);
    await tick(f.watcher);
    expect(f.watcher.stats().failed).toBe(0);
    expect(f.opens.get('keep')).toBe(2);
    // The watch opened again counts as resumed one tick later, when it is still alive.
    expect(f.errors).toHaveLength(1);
    await tick(f.watcher);
    expect(f.errors).toHaveLength(2);
    // The episode ends after the watch has held for `settleTicks` ticks: the timer stops.
    await tick(f.watcher);
    expect(retryArmed(f.watcher)).toBe(true);
    await tick(f.watcher);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(f.errors).toHaveLength(2);
    expect((f.errors[0] as Error).message).toBe('watch broke');
    expect(isResumed(f.errors[1])).toBe(true);
    await write('keep/b.md');
    f.fire('keep', 'b.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'keep/b.md' }]);
  });

  it.each([
    ['only the subfolder is named', ['sub']],
    ['an unknown name is named too', ['sub', 'other.md']],
    ['the event has no file name', [null]],
  ] as [string, (string | null)[]][])(
    'a subfolder replaced by another of the same name is listed afresh (%s)',
    async (_label, names) => {
      await write('sub/old.md');
      const f = start();
      await f.watcher.ready;
      await fs.mkdir(`${root}-stage`, { recursive: true });
      await fs.rename(path.join(root, 'sub'), path.join(`${root}-stage`, 'sub'));
      await write('sub/new.md');
      if (names.includes('other.md')) await write('other.md');
      for (const name of names) f.fire('', name);
      await f.watcher.whenIdle();
      const expected = ['create sub/new.md', 'delete sub/old.md'];
      if (names.includes('other.md')) expected.unshift('create other.md');
      expect(sorted(f.events)).toEqual(expected);
      expect(f.closed.has('sub')).toBe(true);
      expect(f.opens.get('sub')).toBe(2);
      const notice = (e: unknown) => /without a file name/.test((e as Error).message);
      expect(f.errors.filter((e) => !notice(e))).toEqual([]);
      f.events.length = 0;
      await write('sub/later.md');
      f.fire('sub', 'later.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'sub/later.md' }]);
    },
  );

  it('a folder whose listing could not be confirmed is recovered by the timer, with no event', async () => {
    await write('K/old.md');
    const f = start({ retryMs: 10 });
    await f.watcher.ready;
    let deny = true;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: string, ...rest: unknown[]) =>
        deny && ['K', 'N'].includes(path.basename(String(p)))
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))
          : real(p, ...rest)) as never);
    try {
      await write('K/new.md');
      f.fire('K', 'new.md');
      await f.watcher.whenIdle();
      await write('N/a.md');
      f.fire('', 'N');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(2);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 2 });
      deny = false;
      await waitFor(() => f.watcher.stats().failed === 0);
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create K/new.md', 'create N/a.md']);
      expect(f.errors).toHaveLength(3);
      expect(isResumed(f.errors[2])).toBe(true);
      expect(f.opens.get('K')).toBe(1);
      expect(f.opens.get('N')).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('a new subfolder that answers gone before its watch is opened counts as failed and is retried', async () => {
    // The test fires the retry tick itself: with a real 10 ms timer the tick could run before the
    // first `whenIdle()` resolved (a flush slower than 10 ms on a loaded runner) and open N's
    // watch before the assertions that it has none.
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    let once = false;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    // N is there for its listing, but the lstat taken before its watch answers gone (a folder
    // renamed away and back, or swapped in, between the two).
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
      if (!once && bigint && path.basename(String(p)) === 'N') {
        once = true;
        return Promise.reject(Object.assign(new Error('gone for a moment'), { code: 'ENOENT' }));
      }
      return real(p, ...rest);
    }) as never);
    try {
      await write('N/x.md');
      f.fire('', 'N');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'N/x.md' }]);
      expect(f.listeners.has('N')).toBe(false);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
      await tick(f.watcher);
      expect(f.watcher.stats().failed).toBe(0);
      expect(f.opens.get('N')).toBe(1);
      await write('N/y.md');
      f.fire('N', 'y.md');
      await f.watcher.whenIdle();
      expect(f.events.at(-1)).toEqual({ type: 'create', path: 'N/y.md' });
    } finally {
      spy.mockRestore();
    }
  });

  it('a vault folder that answers gone before its watch is opened in the scan is lost, then found back', async () => {
    await write('a.md');
    let once = false;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
      if (!once && bigint && path.resolve(String(p)) === root) {
        once = true;
        return Promise.reject(Object.assign(new Error('gone for a moment'), { code: 'ENOENT' }));
      }
      return real(p, ...rest);
    }) as never);
    try {
      const f = start({ retryMs: 10 });
      await f.watcher.ready;
      // The first look at the vault path showed it gone: lost there, reported once, and nothing
      // below it read.
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
      expect(f.opens.get('')).toBeUndefined();
      expect(codes(f)).toEqual(['ENOENT']);
      await waitFor(() => f.watcher.stats().failed === 0);
      await f.watcher.whenIdle();
      // Found back at a tick: its first confirmed listing reports what is there, and the resume.
      expect(f.opens.get('')).toBe(1);
      expect(codes(f)).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
      expect(f.events).toEqual([{ type: 'create', path: 'a.md' }]);
      await write('b.md');
      f.fire('', 'b.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([
        { type: 'create', path: 'a.md' },
        { type: 'create', path: 'b.md' },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  for (const [label, dangling] of [
    ['a file', false],
    ['a link that leads nowhere', true],
  ] as [string, boolean][]) {
    it(`a vault path that is ${label} is reported once over many ticks, and no watch stays open`, async (ctx) => {
      // Creating a link can need a privilege the machine does not grant.
      if (dangling && !(await canLink())) ctx.skip();
      await write('a.md');
      await write('sub/b.md');
      const f = start({ retryMs: 10 });
      await f.watcher.ready;
      let rootLstats = 0;
      const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
      const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
        if (path.resolve(String(p)) === root) rootLstats += 1;
        return real(p, ...rest);
      }) as never);
      const away = `${root}-away`;
      await fs.rename(root, away);
      try {
        if (dangling) {
          await fs.symlink(path.join(`${root}-stage`, 'nothing'), root, 'junction');
        } else {
          await fs.writeFile(root, 'a file where the vault was');
        }
        f.fire('', 'a.md');
        await f.watcher.whenIdle();
        const seen = rootLstats;
        await waitFor(() => rootLstats >= seen + 5); // five ticks looked at the vault path
        await f.watcher.whenIdle();
        expect(f.errors).toHaveLength(1);
        expect(f.events).toEqual([]);
        expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
        for (const rel of ['', 'sub']) {
          expect(f.opens.get(rel) ?? 0).toBe(f.closes.get(rel) ?? 0);
        }
        await fs.rm(root, { force: true });
        await fs.rename(away, root);
        await waitFor(() => f.errors.some(isResumed));
        await f.watcher.whenIdle();
        expect(f.errors).toHaveLength(2);
        expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
      } finally {
        spy.mockRestore();
        // Put the vault folder back if the test ended before it did.
        if (await fs.lstat(away).catch(() => null)) {
          await fs.rm(root, { recursive: true, force: true });
          await fs.rename(away, root);
        }
      }
    });
  }

  it('a watch that breaks right after it opens is reported once, and resumed once it holds', async () => {
    await write('share/a.md');
    const f = start({ retryMs: BY_HAND, settleTicks: 3 });
    await f.watcher.ready;
    const breakIt = async () => {
      f.handleErrors.get('share')?.(Object.assign(new Error('watch broke'), { code: 'EBROKE' }));
      await f.watcher.whenIdle();
    };
    await breakIt();
    // Ten ticks open it again, and each opening breaks before any tick has seen it alive.
    for (let opening = 2; opening <= 11; opening++) {
      await tick(f.watcher);
      expect(f.opens.get('share')).toBe(opening);
      expect(heldOf(f.watcher, 'share')).toBe(0);
      await breakIt();
      expect(codes(f)).toEqual(['EBROKE']);
    }
    // It stops breaking: the tick that opens it reports nothing, the next one finds it alive.
    await tick(f.watcher);
    expect(f.opens.get('share')).toBe(12);
    expect(codes(f)).toEqual(['EBROKE']);
    await tick(f.watcher);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    // The episode ends after the watch has held for `settleTicks` ticks: the timer stops.
    await tick(f.watcher);
    await tick(f.watcher);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
  });

  it('a watch that breaks after each tick that saw it alive is one episode: one report each way', async () => {
    await write('share/a.md');
    const f = start({ retryMs: BY_HAND, settleTicks: 3 });
    await f.watcher.ready;
    expect(retryArmed(f.watcher)).toBe(false);
    const breakIt = async () => {
      f.handleErrors.get('share')?.(Object.assign(new Error('watch broke'), { code: 'EBROKE' }));
      await f.watcher.whenIdle();
    };
    await breakIt();
    expect(codes(f)).toEqual(['EBROKE']);
    // Twenty openings, each broken right after a tick found it alive.
    for (let opening = 2; opening <= 21; opening++) {
      await tick(f.watcher);
      expect(f.opens.get('share')).toBe(opening);
      expect(heldOf(f.watcher, 'share')).toBe(0);
      // A reopening within the episode is silent; only the first alive tick reports the resume.
      expect(codes(f)).toEqual(opening === 2 ? ['EBROKE'] : ['EBROKE', WATCH_RESUMED_CODE]);
      await tick(f.watcher);
      expect(heldOf(f.watcher, 'share')).toBe(1);
      expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
      expect(retryArmed(f.watcher)).toBe(true);
      await breakIt();
      expect(f.watcher.stats().failed).toBe(1);
      expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    }
    // It stops breaking: after `settleTicks` ticks alive the episode ends and the timer stops.
    await tick(f.watcher);
    expect(f.opens.get('share')).toBe(22);
    for (const held of [1, 2]) {
      await tick(f.watcher);
      expect(heldOf(f.watcher, 'share')).toBe(held);
      expect(retryArmed(f.watcher)).toBe(true);
    }
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'share')).toBe(0);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(f.watcher.stats().failed).toBe(0);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    // A break after the episode ended is a new episode, reported again.
    await breakIt();
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE, 'EBROKE']);
    expect(retryArmed(f.watcher)).toBe(true);
  });

  it('a watch that breaks while the tick that reopened it is still listing is not counted as alive', async () => {
    await write('share/a.md');
    const f = start({ retryMs: BY_HAND, settleTicks: 3 });
    await f.watcher.ready;
    const broke = () => Object.assign(new Error('watch broke'), { code: 'EBROKE' });
    f.handleErrors.get('share')?.(broke());
    await f.watcher.whenIdle();
    expect(codes(f)).toEqual(['EBROKE']);
    // The reopening tick's listing of `share` runs with the new watch already open: it breaks
    // there, before the tick has finished.
    let pending = true;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (pending && path.basename(String(p)) === 'share') {
        pending = false;
        f.handleErrors.get('share')?.(broke());
      }
      return real(p, ...rest);
    }) as never);
    try {
      await tick(f.watcher);
    } finally {
      spy.mockRestore();
    }
    expect(pending).toBe(false);
    expect(f.opens.get('share')).toBe(2);
    expect(f.closes.get('share')).toBe(2);
    expect(f.watcher.stats().failed).toBe(1);
    expect(heldOf(f.watcher, 'share')).toBe(0);
    expect(codes(f)).toEqual(['EBROKE']);
    expect(retryArmed(f.watcher)).toBe(true);
    // The next tick opens it again; the resume waits for a tick that finds that watch alive.
    await tick(f.watcher);
    expect(f.opens.get('share')).toBe(3);
    expect(f.watcher.stats().failed).toBe(0);
    expect(heldOf(f.watcher, 'share')).toBe(0);
    expect(codes(f)).toEqual(['EBROKE']);
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'share')).toBe(1);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'share')).toBe(2);
    expect(retryArmed(f.watcher)).toBe(true);
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'share')).toBe(0);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(f.opens.get('share')).toBe(3);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
  });

  it('a first watch that breaks while its opening tick is still listing is not reported as back', async () => {
    const f = start({ retryMs: BY_HAND, settleTicks: 3 });
    await f.watcher.ready;
    // N gets no watch and no episode: the lstat taken before its watch answers gone.
    let gone = true;
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
      if (gone && bigint && path.basename(String(p)) === 'N') {
        gone = false;
        return Promise.reject(Object.assign(new Error('gone for a moment'), { code: 'ENOENT' }));
      }
      return realLstat(p, ...rest);
    }) as never);
    try {
      await write('N/x.md');
      f.fire('', 'N');
      await f.watcher.whenIdle();
    } finally {
      lstatSpy.mockRestore();
    }
    expect(gone).toBe(false);
    expect(f.opens.get('N')).toBeUndefined();
    expect(f.watcher.stats().failed).toBe(1);
    expect(codes(f)).toEqual([]);
    // The tick that opens its watch lists it, and the new watch breaks during that listing.
    let pending = true;
    const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((
      p: string,
      ...rest: unknown[]
    ) => {
      if (pending && path.basename(String(p)) === 'N') {
        pending = false;
        f.handleErrors.get('N')?.(Object.assign(new Error('watch broke'), { code: 'EBROKE' }));
      }
      return realReaddir(p, ...rest);
    }) as never);
    try {
      await tick(f.watcher);
    } finally {
      readdirSpy.mockRestore();
    }
    expect(pending).toBe(false);
    expect(f.opens.get('N')).toBe(1);
    expect(codes(f)).toEqual(['EBROKE']);
    expect(f.watcher.stats().failed).toBe(1);
    expect(retryArmed(f.watcher)).toBe(true);
    // The next tick opens it again, silently; the first tick that finds it alive reports it back.
    await tick(f.watcher);
    expect(f.opens.get('N')).toBe(2);
    expect(f.watcher.stats().failed).toBe(0);
    expect(codes(f)).toEqual(['EBROKE']);
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'N')).toBe(1);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'N')).toBe(2);
    expect(retryArmed(f.watcher)).toBe(true);
    await tick(f.watcher);
    expect(heldOf(f.watcher, 'N')).toBe(0);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(f.opens.get('N')).toBe(2);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    expect(f.events).toEqual([{ type: 'create', path: 'N/x.md' }]);
  });

  it('a listing that fails inside an open episode gets its own recovery report', async () => {
    await write('K/a.md');
    const f = start({ retryMs: BY_HAND, settleTicks: 3 });
    await f.watcher.ready;
    // An episode whose resume has been reported, with the watch alive.
    f.handleErrors.get('K')?.(Object.assign(new Error('watch broke'), { code: 'EBROKE' }));
    await f.watcher.whenIdle();
    await tick(f.watcher); // opens it again
    await tick(f.watcher); // finds it alive
    expect(heldOf(f.watcher, 'K')).toBe(1);
    expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE]);
    let failures = 1;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.basename(String(p)) === 'K' && failures > 0) {
        failures -= 1;
        return Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }));
      }
      return real(p, ...rest);
    }) as never);
    try {
      await write('K/new.md');
      f.fire('K', 'new.md');
      await f.watcher.whenIdle();
      // The failed listing is reported.
      expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE, 'EIO']);
      expect(f.events).toEqual([]);
      expect(f.watcher.stats().failed).toBe(1);
      // The tick that lists K again reports its recovery; that tick neither counts nor resets.
      await tick(f.watcher);
      expect(codes(f)).toEqual(['EBROKE', WATCH_RESUMED_CODE, 'EIO', WATCH_RESUMED_CODE]);
      expect(f.events).toEqual([{ type: 'create', path: 'K/new.md' }]);
      expect(f.watcher.stats().failed).toBe(0);
      expect(heldOf(f.watcher, 'K')).toBe(1);
      // Later alive ticks add nothing, and the episode ends.
      await tick(f.watcher);
      expect(heldOf(f.watcher, 'K')).toBe(2);
      expect(retryArmed(f.watcher)).toBe(true);
      await tick(f.watcher);
      expect(retryArmed(f.watcher)).toBe(false);
      expect(codes(f)).toHaveLength(4);
    } finally {
      spy.mockRestore();
    }
  });

  it('a subfolder replaced twice during the identity check is handled as replaced', async () => {
    await write('sub/old.md');
    const stage = `${root}-stage`;
    await fs.mkdir(stage, { recursive: true });
    const f = start({ retryMs: 60_000 });
    await f.watcher.ready;
    await fs.rename(path.join(root, 'sub'), path.join(stage, 'sub1'));
    await write('sub/second.md');
    const sub = path.join(root, 'sub');
    let reads = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    // The second replacement lands right before the re-read of the identity.
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: string, ...rest: unknown[]) => {
      const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
      if (bigint && path.resolve(String(p)) === sub) {
        reads += 1;
        if (reads === 2) {
          await fs.rename(sub, path.join(stage, 'sub2'));
          await write('sub/third.md');
        }
      }
      return real(p, ...rest);
    }) as never);
    try {
      f.fire('', 'sub');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(sorted(f.events)).toEqual(['create sub/third.md', 'delete sub/old.md']);
    expect(f.opens.get('sub')).toBe(2);
    expect(testView(f.watcher).identityOff).toBe(false);
    expect(f.errors).toEqual([]);
  });

  it('a vault folder that goes away between the two identity reads is lost, nothing dropped', async () => {
    await write('a.md');
    await write('sub/b.md');
    const f = start({ retryMs: 60_000 });
    await f.watcher.ready;
    await fs.rm(path.join(root, 'sub'), { recursive: true });
    let rootReads = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    // The root's first identity read looks like another folder; the re-read finds it gone.
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: string, ...rest: unknown[]) => {
      const bigint = (rest[0] as { bigint?: boolean } | undefined)?.bigint === true;
      if (bigint && path.resolve(String(p)) === root) {
        rootReads += 1;
        if (rootReads >= 2) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        const st = (await real(p, ...rest)) as { ino: bigint };
        st.ino += 1_000_000n;
        return st;
      }
      return real(p, ...rest);
    }) as never);
    try {
      f.fire('sub', 'b.md');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(f.events).toEqual([]);
    expect(f.errors).toHaveLength(1);
    expect((f.errors[0] as NodeJS.ErrnoException).code).toBe('ENOENT');
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
  });

  it('once the vault folder is lost, the pass that found it adds nothing more, through the link', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('a.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    await write('n1/x.md');
    await write('n2/secret.md');
    // The vault folder is moved away and a link left at its path, at the moment the first new
    // folder is listed: that listing answers gone, and the vault folder is found lost.
    let swapped = false;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation((async (
      p: unknown,
      ...rest: unknown[]
    ) => {
      if (!swapped && path.basename(String(p)) === 'n1') {
        swapped = true;
        await fs.rename(root, `${root}-away`);
        await fs.symlink(`${root}-away`, root, 'junction');
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      return real(p, ...rest);
    }) as never);
    let n2Looks = 0;
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (swapped && path.relative(root, String(p)).split(path.sep)[0] === 'n2') n2Looks += 1;
      return realLstat(p, ...rest);
    }) as never);
    try {
      f.fire('', 'n1', 'rename');
      f.fire('', 'n2', 'rename');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
      lstatSpy.mockRestore();
    }
    expect(swapped).toBe(true);
    // The same pass does not go on to `n2`: nothing is opened, looked at or read through the link.
    expect(f.opens.get('n2')).toBeUndefined();
    expect(n2Looks).toBe(0);
    expect(f.events).toEqual([]);
    expect(codes(f)).toEqual(['ENOENT']);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
  });

  it('a vault folder lost in the middle of an episode is a break: what the episode counted is reset', async () => {
    await write('sub/a.md');
    const failFor = ['sub'];
    const f = start({ retryMs: BY_HAND, settleTicks: 10 }, failFor);
    await f.watcher.ready;
    failFor.length = 0;
    await tick(f.watcher); // opens its watch
    await tick(f.watcher); // finds it alive
    expect(heldOf(f.watcher, 'sub')).toBe(1);
    const moveBack = await moveRootAway();
    try {
      f.fire('', 'a.md', 'rename');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOSPC', WATCH_RESUMED_CODE, 'ENOENT']);
      expect(heldOf(f.watcher, 'sub')).toBe(0);
    } finally {
      await moveBack();
    }
  });

  it('a tick that meets a link at the vault path while opening its watch reads nothing below it', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('top.md');
    await write('sub/b.md');
    const failFor = [''];
    const f = start({ retryMs: BY_HAND }, failFor); // the vault folder has no watch: it is due
    await f.watcher.ready;
    failFor.length = 0;
    const away = `${root}-away`;
    await fs.rename(root, away);
    await fs.symlink(away, root, 'junction');
    const looks = recordLooks();
    try {
      await tick(f.watcher);
    } finally {
      looks.restore();
    }
    try {
      // The `lstat` before the watch shows a link: the vault folder is lost there, and nothing is
      // listed, `lstat`-ed or watched through the link.
      expect(looks.list()).toEqual(['lstat ']);
      expect(f.opens.get('')).toBeUndefined();
      expect(codes(f)).toEqual(['ENOSPC', 'ENOTDIR']);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
    } finally {
      await fs.rm(root, { force: true });
      await fs.rename(away, root);
    }
    await tick(f.watcher);
    expect(codes(f)).toEqual(['ENOSPC', 'ENOTDIR', WATCH_RESUMED_CODE]);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    expect(f.events).toEqual([]);
  });

  it('a scan that meets a link at the vault path reads nothing below it, and the tick finds it back', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('top.md');
    await write('sub/b.md');
    const away = `${root}-away`;
    await fs.rename(root, away);
    await fs.symlink(away, root, 'junction');
    const looks = recordLooks();
    let f: Fake;
    try {
      f = start({ retryMs: BY_HAND });
      await f.watcher.ready;
    } finally {
      looks.restore();
    }
    try {
      expect(looks.list()).toEqual(['lstat ']);
      expect(f.opens.get('')).toBeUndefined();
      expect(codes(f)).toEqual(['ENOTDIR']);
      // Lost from the start: the vault folder is tracked, nothing below it, and it counts.
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
      expect(retryArmed(f.watcher)).toBe(true);
    } finally {
      await fs.rm(root, { force: true });
      await fs.rename(away, root);
    }
    await tick(f.watcher);
    expect(codes(f)).toEqual(['ENOTDIR', WATCH_RESUMED_CODE]);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    expect(sorted(f.events)).toEqual(['create sub/b.md', 'create top.md']);
  });

  it('a vault folder moved away with a link left at its path is lost, not followed', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('top.md');
    await write('sub/b.md');
    const f = start({ retryMs: 10 });
    await f.watcher.ready;
    const away = `${root}-away`;
    await fs.rename(root, away);
    await fs.symlink(away, root, 'junction');
    let rootListings = 0;
    let rootLstats = 0;
    const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) rootListings += 1;
      return realReaddir(p, ...rest);
    }) as never);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) rootLstats += 1;
      return realLstat(p, ...rest);
    }) as never);
    try {
      await fs.writeFile(path.join(away, 'later.md'), 'x');
      f.fire('', 'later.md');
      await f.watcher.whenIdle();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(1);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
      // Five ticks look at the path and list nothing through the link.
      const listings = rootListings;
      const attempts = sum(f.attempts);
      const seen = rootLstats;
      await waitFor(() => rootLstats >= seen + 5);
      await f.watcher.whenIdle();
      expect(rootListings).toBe(listings);
      expect(sum(f.attempts)).toBe(attempts);
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(1);
      // A real folder back at the path: the watcher recovers.
      await fs.rm(root, { force: true });
      await fs.rename(away, root);
      await waitFor(() => f.errors.some(isResumed));
      await f.watcher.whenIdle();
      expect(f.events).toEqual([{ type: 'create', path: 'later.md' }]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    } finally {
      spy.mockRestore();
      lstatSpy.mockRestore();
      if (await fs.lstat(away).catch(() => null)) {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rename(away, root);
      }
    }
  });

  it('a retry never opens a watch on a folder that became a link', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await fs.mkdir(`${root}-stage`, { recursive: true });
    await fs.writeFile(path.join(`${root}-stage`, 'secret.md'), 's');
    await write('bad/b.md');
    const failFor = ['bad'];
    // Ticks by hand: a timer's tick between reading `attempts` and the swap would try the folder
    // while it is still one (under load, removing it can take longer than a short period).
    const f = start({ retryMs: BY_HAND }, failFor);
    await f.watcher.ready;
    const attempts = f.attempts.get('bad') ?? 0;
    await fs.rm(path.join(root, 'bad'), { recursive: true });
    await fs.symlink(`${root}-stage`, path.join(root, 'bad'), 'junction');
    failFor.length = 0;
    await tick(f.watcher);
    expect(f.watcher.stats().folders).toBe(1);
    expect(f.attempts.get('bad') ?? 0).toBe(attempts);
    expect(f.opens.get('bad') ?? 0).toBe(0);
    expect(f.events).toEqual([{ type: 'delete', path: 'bad/b.md' }]);
  });

  it("a sub-folder's listing failure stays reported until its own listing works, whatever its parent sees", async () => {
    await write('sub/a.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    let fail = true;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        fail && path.basename(String(p)) === 'sub'
          ? Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }))
          : real(p, ...rest)) as never);
    try {
      f.fire('sub', 'a.md', 'rename');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO']);
      // The parent's `lstat` of the name works (Windows names a sub-folder in its parent's events
      // for every change inside it): that says nothing about the sub-folder's own listing.
      f.fire('', 'sub', 'change');
      await f.watcher.whenIdle();
      f.fire('sub', 'a.md', 'rename');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO']);
      // Its own listing works: the failure is over (its recovery reported), and a new one is
      // reported again.
      fail = false;
      f.fire('sub', 'a.md', 'rename');
      await f.watcher.whenIdle();
      expect(f.watcher.stats().failed).toBe(0);
      fail = true;
      f.fire('sub', 'a.md', 'rename');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO', WATCH_RESUMED_CODE, 'EIO']);
    } finally {
      spy.mockRestore();
    }
  });

  it("a file's failure and a folder's failure under one name never hide each other", async () => {
    await write('x', 'a file');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    let failLstat = true;
    const lstatSpy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        failLstat && path.basename(String(p)) === 'x'
          ? Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }))
          : realLstat(p, ...rest)) as never);
    const readdirSpy = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        path.basename(String(p)) === 'x'
          ? Promise.reject(Object.assign(new Error('another i/o error'), { code: 'EIO2' }))
          : realReaddir(p, ...rest)) as never);
    try {
      // The file's `lstat` fails: reported.
      f.fire('', 'x', 'change');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO']);
      // A folder of that name replaces it, and its first listing fails: reported too.
      failLstat = false;
      await fs.rm(path.join(root, 'x'));
      await write('x/in.md');
      f.fire('', 'x', 'rename');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO', 'EIO2']);
      expect(f.events).toEqual([{ type: 'delete', path: 'x' }]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
    } finally {
      lstatSpy.mockRestore();
      readdirSpy.mockRestore();
    }
  });

  it("a parent's mark for a name whose lstat failed lasts while the name is listed, and no longer", async () => {
    await write('x/in.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const marks = () => testView(f.watcher).folders.get('')?.reported.entries;
    let deny = false;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        deny && path.basename(String(p)) === 'x'
          ? Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }))
          : real(p, ...rest)) as never);
    const step = async (name: 'change' | 'rename') => {
      f.fire('', 'x', name);
      await f.watcher.whenIdle();
    };
    try {
      // The `lstat` of the sub-folder's name fails: reported once, marked on the parent.
      deny = true;
      await step('change');
      expect(codes(f)).toEqual(['EIO']);
      // The sub-folder is removed while the name is still listed (a file took its place): the
      // mark stays, so a further failure of the name is not reported again.
      deny = false;
      await fs.rm(path.join(root, 'x'), { recursive: true });
      await write('x', 'a file now');
      await step('rename');
      expect(sorted(f.events)).toEqual(['create x', 'delete x/in.md']);
      deny = true;
      await step('change');
      expect(codes(f)).toEqual(['EIO']);
      expect([...(marks() ?? [])]).toEqual(['x']);
      // One end: an `lstat` of it works, the mark goes, and a new failure is reported.
      deny = false;
      await step('change');
      expect([...(marks() ?? [])]).toEqual([]);
      deny = true;
      await step('change');
      expect(codes(f)).toEqual(['EIO', 'EIO']);
      // The other end: the name leaves the listing, the mark goes with it.
      deny = false;
      await fs.rm(path.join(root, 'x'));
      await step('rename');
      expect([...(marks() ?? [])]).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  /** Makes each listing of a folder named `name` answer with the next code of `plan` (its last
   *  one from then on; 'ok' lists it), and counts the vault folder's listings. */
  const planListings = (name: string, plan: string[]) => {
    let roots = 0;
    const left = [...plan];
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) roots += 1;
      if (path.basename(String(p)) === name) {
        const code = left.length > 1 ? left.shift() : left[0];
        if (code && code !== 'ok') {
          return Promise.reject(Object.assign(new Error('planned'), { code }));
        }
      }
      return real(p, ...rest);
    }) as never);
    return { roots: () => roots, restore: () => spy.mockRestore() };
  };

  it("a listing that recovers through an event's flush reports the resume, once", async () => {
    await write('a/n1.md', 'one');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    // The listing of `a` fails twice (reported once), then works.
    const plan = planListings('a', ['EIO', 'EIO', 'ok']);
    try {
      f.fire('a', 'x.md', 'rename');
      await f.watcher.whenIdle();
      // An edit while `a` cannot be listed: its event's flush fails again, silently.
      await write('a/n1.md', 'one, edited while a cannot be listed');
      f.fire('a', 'n1.md', 'change');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO']);
      // A later event's listing is confirmed: the recovery is reported, so the caller
      // reconciles the edit no event could deliver.
      await write('a/new.md');
      f.fire('a', 'new.md', 'rename');
      await f.watcher.whenIdle();
    } finally {
      plan.restore();
    }
    expect(f.events).toEqual([{ type: 'create', path: 'a/new.md' }]);
    expect(codes(f)).toEqual(['EIO', WATCH_RESUMED_CODE]);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    // The tick has nothing left to report.
    await tick(f.watcher);
    expect(codes(f)).toEqual(['EIO', WATCH_RESUMED_CODE]);
  });

  it('folders that recover in one flush batch make one resume report', async () => {
    await write('a/n.md');
    await write('b/n.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    let fail = true;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(((p: unknown, ...rest: unknown[]) =>
        fail && ['a', 'b'].includes(path.basename(String(p)))
          ? Promise.reject(Object.assign(new Error('i/o error'), { code: 'EIO' }))
          : real(p, ...rest)) as never);
    try {
      f.fire('a', 'x.md', 'rename');
      f.fire('b', 'x.md', 'rename');
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['EIO', 'EIO']);
      fail = false;
      f.fire('a', 'x.md', 'rename'); // one batch: both events within the coalescing period
      f.fire('b', 'x.md', 'rename');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(codes(f)).toEqual(['EIO', 'EIO', WATCH_RESUMED_CODE]);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 3, failed: 0 });
  });

  it('a new folder whose first listing is confirmed by a flush reports no resume', async () => {
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    await write('fresh/n.md');
    f.fire('', 'fresh', 'rename');
    await f.watcher.whenIdle();
    await write('fresh/m.md');
    f.fire('fresh', 'm.md', 'rename');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create fresh/m.md', 'create fresh/n.md']);
    expect(f.errors).toEqual([]);
  });

  it('a remembered sub-folder that cannot be watched is reported once in all, not at every tick', async () => {
    await write('top.md');
    await fs.mkdir(path.join(root, 'g'));
    // `g`'s listing always answers gone (a stale cached listing), and no watch can be opened on
    // it (the system's watch limit).
    const plan = planListings('g', ['ENOENT']);
    try {
      const f = start({ retryMs: BY_HAND }, ['g']);
      await f.watcher.ready;
      await f.watcher.whenIdle();
      expect(codes(f)).toEqual(['ENOSPC', 'ENOENT']);
      // Each tick lists the vault folder, adds `g` again, cannot watch it, and drops it: the
      // name's report stands for all of it.
      for (let i = 1; i <= 5; i++) await tick(f.watcher);
      expect(codes(f)).toEqual(['ENOSPC', 'ENOENT']);
      expect(plan.roots()).toBe(6);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
    } finally {
      plan.restore();
    }
  });

  it('a remembered sub-folder is tried again by the next tick within an open episode too', async () => {
    await write('g/in.md');
    const failFor = [''];
    // The vault folder's watch fails at the start (an episode opens); `g` answers gone at the
    // scan and at the first tick, then lists.
    const plan = planListings('g', ['ENOENT', 'ENOENT', 'ok']);
    try {
      const f = start({ retryMs: BY_HAND, settleTicks: 4 }, failFor);
      await f.watcher.ready;
      await f.watcher.whenIdle();
      failFor.length = 0;
      expect(codes(f)).toEqual(['ENOSPC', 'ENOENT']);
      await tick(f.watcher); // reopens the vault folder's watch (`back`), lists it: `g` gone again
      expect(plan.roots()).toBe(2);
      expect(f.events).toEqual([]);
      // The next tick counts the watch alive (its resume) and lists the vault folder once for
      // the name it remembers, which adds `g`.
      await tick(f.watcher);
      expect(plan.roots()).toBe(3);
      expect(f.events).toEqual([{ type: 'create', path: 'g/in.md' }]);
      expect(codes(f)).toEqual(['ENOSPC', 'ENOENT', WATCH_RESUMED_CODE]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
      // Nothing left to try: the ticks that end the episodes list nothing. `g` came back under a
      // remembered name, in an episode its name's report opened: its first alive tick reports
      // its resume, once.
      for (let i = 0; i < 4; i++) await tick(f.watcher);
      expect(plan.roots()).toBe(3);
      expect(codes(f)).toEqual(['ENOSPC', 'ENOENT', WATCH_RESUMED_CODE, WATCH_RESUMED_CODE]);
      expect(retryArmed(f.watcher)).toBe(false);
    } finally {
      plan.restore();
    }
  });

  it('a remembered sub-folder that is tracked again, unconfirmed, is counted once and retried by itself', async () => {
    await write('g/in.md');
    // `g` answers gone at the scan (remembered by the vault folder), then fails with EIO.
    const plan = planListings('g', ['ENOENT', 'EIO']);
    try {
      const f = start({ retryMs: BY_HAND });
      await f.watcher.ready;
      await f.watcher.whenIdle();
      // Remembered, not tracked: the vault folder counts.
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
      await tick(f.watcher); // lists the vault folder, which adds `g`: its listing fails
      expect(plan.roots()).toBe(2);
      expect(codes(f)).toEqual(['ENOENT', 'EIO']);
      // Tracked and unconfirmed: `g` counts, the vault folder no longer does.
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
      // `g` is retried on its own; the vault folder is not listed again for it.
      for (let i = 0; i < 3; i++) await tick(f.watcher);
      expect(plan.roots()).toBe(2);
      expect(codes(f)).toEqual(['ENOENT', 'EIO']);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
      // Its listing works again: confirmed, the name forgotten, nothing counts; the recovery is
      // reported, and so is the resume of the episode the name's report opened, once it holds.
      plan.restore();
      await tick(f.watcher);
      expect(f.events).toEqual([{ type: 'create', path: 'g/in.md' }]);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
      for (let i = 0; i < 12 && retryArmed(f.watcher); i++) await tick(f.watcher);
      expect(retryArmed(f.watcher)).toBe(false);
      expect(codes(f)).toEqual(['ENOENT', 'EIO', WATCH_RESUMED_CODE, WATCH_RESUMED_CODE]);
    } finally {
      plan.restore();
    }
  });

  it('a flush that confirms a listing the reopening tick could not use drops the stamps', async () => {
    await write('b/a.md', 'one');
    await write('b/z.md', 'two');
    const f = start({ retryMs: BY_HAND, settleTicks: 10 });
    await f.watcher.ready;
    const stampsOf = () => testView(f.watcher).folders.get('b')?.stamps;
    // The watch of `b` breaks: its job records the stamps (compared by them while unwatched).
    f.handleErrors.get('b')?.(Object.assign(new Error('broke'), { code: 'EBROKE' }));
    await f.watcher.whenIdle();
    expect(stampsOf()).not.toBeNull();
    // The tick that reopens the watch cannot list `b`: the stamps stay, the folder is due.
    const plan = planListings('b', ['EIO', 'ok']);
    try {
      await tick(f.watcher);
    } finally {
      plan.restore();
    }
    expect(f.opens.get('b')).toBe(2);
    expect(stampsOf()).not.toBeNull();
    // An event's flush lists and confirms `b`: watched, compared, the stamps are not needed.
    await write('b/new.md');
    f.fire('b', 'new.md', 'rename');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'b/new.md' }]);
    expect(stampsOf()).toBeNull();
    // A later listing of `b` makes no `lstat` per file.
    const looks: string[] = [];
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      looks.push(path.relative(root, String(p)).split(path.sep).join('/'));
      return real(p, ...rest);
    }) as never);
    try {
      await write('b/later.md');
      f.fire('b', 'later.md', 'rename');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(looks.filter((rel) => rel.startsWith('b/'))).toEqual([]);
    expect(f.events.at(-1)).toEqual({ type: 'create', path: 'b/later.md' });
  });

  it('a break whose job throws leaves the folder without a watch, retried, not broken', async () => {
    await write('sub/a.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    // The job's confirmation of `sub` throws, once: the `lstat` of the folder answers with stats
    // that throw when asked what they are.
    let throwOnce = true;
    const subAbs = path.join(root, 'sub');
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (
      p: unknown,
      ...rest: unknown[]
    ) => {
      const st = await real(p, ...rest);
      if (!throwOnce || path.resolve(String(p)) !== subAbs) return st;
      throwOnce = false;
      return Object.assign(Object.create(st as object), {
        isDirectory: () => {
          throw new Error('confirm broke');
        },
      });
    }) as never);
    try {
      f.handleErrors.get('sub')?.(Object.assign(new Error('broke'), { code: 'EBROKE' }));
      await f.watcher.whenIdle(); // the invariants: no folder `broken` at idle, the timer armed
    } finally {
      spy.mockRestore();
    }
    expect(f.errors.map((e) => (e as Error).message)).toEqual(['confirm broke']);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 1 });
    await tick(f.watcher);
    expect(f.opens.get('sub')).toBe(2);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
  });

  it('a sub-folder that answers gone during its first listing is tried again by the next tick', async () => {
    await write('top.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    // A new folder whose first listing answers gone (the vault folder renamed away and back
    // around it), although it is there.
    await write('N/x.md');
    let once = true;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (once && path.basename(String(p)) === 'N') {
        once = false;
        return Promise.reject(Object.assign(new Error('gone for a moment'), { code: 'ENOENT' }));
      }
      return real(p, ...rest);
    }) as never);
    try {
      f.fire('', 'N', 'rename');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    // Not tracked, but remembered by its parent: reported once, counted, retried.
    expect(f.events).toEqual([]);
    expect(codes(f)).toEqual(['ENOENT']);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
    expect(retryArmed(f.watcher)).toBe(true);
    // The next tick lists the parent again, which adds it.
    await tick(f.watcher);
    expect(f.events).toEqual([{ type: 'create', path: 'N/x.md' }]);
    expect(f.opens.get('N')).toBe(2);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    expect(codes(f)).toEqual(['ENOENT']);
    // Back under a remembered name: its name's report opened an episode, which its watch now
    // ends, with one resume at its first alive tick.
    await tick(f.watcher);
    expect(codes(f)).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
    for (let i = 0; i < 12 && retryArmed(f.watcher); i++) await tick(f.watcher);
    expect(retryArmed(f.watcher)).toBe(false);
    expect(codes(f)).toEqual(['ENOENT', WATCH_RESUMED_CODE]);
  });

  it('a name the listing shows and the system cannot open: one parent listing per tick, one report', async () => {
    await write('top.md');
    await write('ghost/g.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    let rootListings = 0;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === root) rootListings += 1;
      if (path.basename(String(p)) === 'ghost') {
        return Promise.reject(Object.assign(new Error('not there'), { code: 'ENOENT' }));
      }
      return real(p, ...rest);
    }) as never);
    try {
      // Dropped as gone (it had a confirmed listing: its parent is listed once at once), then
      // dropped again during its own first listing: remembered by the parent.
      f.fire('ghost', 'x.md', 'rename');
      await f.watcher.whenIdle();
      expect(rootListings).toBe(1);
      expect(codes(f)).toEqual(['ENOENT']);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
      // Five ticks: one listing of the parent each, never more, and no further report.
      for (let i = 1; i <= 5; i++) {
        await tick(f.watcher);
        expect(rootListings).toBe(1 + i);
      }
      expect(codes(f)).toEqual(['ENOENT']);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
      // The name leaves the listing: forgotten, nothing left to retry.
      spy.mockRestore();
      await fs.rm(path.join(root, 'ghost'), { recursive: true });
      await tick(f.watcher);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 0 });
      expect(retryArmed(f.watcher)).toBe(false);
      expect(f.events).toEqual([{ type: 'delete', path: 'ghost/g.md' }]);
      expect(codes(f)).toEqual(['ENOENT']);
    } finally {
      spy.mockRestore();
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'a folder named with a byte that is not UTF-8 costs its parent one listing per tick (Linux)',
    async () => {
      // Node decodes the name with U+FFFD, so the path built from it does not exist: its listing
      // answers gone every time, while the vault folder's listing keeps showing a folder.
      await fs.mkdir(Buffer.concat([Buffer.from(`${root}${path.sep}`), Buffer.from([0xe9])]));
      await write('note.md');
      const roots = countRootListings();
      try {
        const f = start({ retryMs: BY_HAND });
        await f.watcher.ready;
        expect(await idleWithin(f.watcher)).toBe(true);
        // Remembered by the vault folder: reported once, counted, retried at each tick.
        expect(codes(f)).toEqual(['ENOENT']);
        expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 1 });
        expect(roots.count()).toBe(1);
        for (let i = 1; i <= 5; i++) {
          await tick(f.watcher);
          expect(roots.count()).toBe(1 + i);
        }
        await write('new.md');
        f.fire('', 'new.md', 'rename');
        expect(await idleWithin(f.watcher)).toBe(true);
        await write('note.md', 'edited, and longer');
        f.fire('', 'note.md', 'change');
        expect(await idleWithin(f.watcher)).toBe(true);
        expect(f.events).toEqual([
          { type: 'create', path: 'new.md' },
          { type: 'update', path: 'note.md' },
        ]);
        expect(codes(f)).toEqual(['ENOENT']);
        // The ticks' listings and the event's: nothing more, nothing in between.
        expect(roots.count()).toBe(7);
      } finally {
        roots.restore();
      }
    },
  );

  it('a sub-folder found replaced again at every look costs its parent one listing per tick', async () => {
    await write('sub/a.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const roots = countRootListings();
    const moving = identityMovesWithOpens(f, 'sub');
    try {
      f.fire('', 'sub', 'change');
      expect(await idleWithin(f.watcher)).toBe(true);
      // Replaced once: dropped and added again by the parent's listing; the folder added again
      // is "replaced" during its own first listing: dropped, and remembered by its parent.
      expect(roots.count()).toBe(1);
      expect(f.opens.get('sub')).toBe(2);
      expect(codes(f)).toEqual(['EREPLACED']);
      expect(retryArmed(f.watcher)).toBe(true);
      // Each tick tries it again with one listing of its parent, and reports nothing more.
      await tick(f.watcher);
      expect(roots.count()).toBe(2);
      expect(f.opens.get('sub')).toBe(3);
      expect(codes(f)).toEqual(['EREPLACED']);
    } finally {
      moving.mockRestore();
      roots.restore();
    }
  });

  it('a vault folder found replaced again at every look is retried by the timer, not at once', async () => {
    await write('a.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const roots = countRootListings();
    const moving = identityMovesWithOpens(f, '');
    try {
      f.fire('', 'a.md', 'change');
      expect(await idleWithin(f.watcher)).toBe(true);
      // Replaced: the whole tree went through one retry at once; the folder that retry found was
      // "replaced" during its own first listing, so the next look waits for the timer.
      expect(roots.count()).toBe(1);
      expect(retryArmed(f.watcher)).toBe(true);
      await tick(f.watcher);
      expect(roots.count()).toBe(2);
      expect(retryArmed(f.watcher)).toBe(true);
    } finally {
      moving.mockRestore();
      roots.restore();
    }
  });

  it('a sub-folder dropped as gone while it is still there is listed again from its parent', async () => {
    await write('top.md');
    await write('sub/b.md');
    await write('sub/deep/c.md');
    // No retry tick and no reconcile can bring it back here: only the watcher's own listing.
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    const before = f.watcher.stats();
    expect(before).toEqual({ mode: 'events', folders: 3, failed: 0 });
    // Its listing answers gone once (the vault folder away for a moment and back before the
    // `lstat` of the vault folder that follows), although it never left the disk.
    let once = true;
    const real = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(((p: string, ...rest: unknown[]) => {
      if (once && path.basename(String(p)) === 'sub') {
        once = false;
        return Promise.reject(Object.assign(new Error('gone for a moment'), { code: 'ENOENT' }));
      }
      return real(p, ...rest);
    }) as never);
    try {
      await write('sub/x.md');
      f.fire('sub', 'x.md');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(once).toBe(false);
    // Dropped first, then its parent's listing finds it and adds it again with new watches.
    expect(sorted(f.events.slice(0, 2))).toEqual(['delete sub/b.md', 'delete sub/deep/c.md']);
    expect(sorted(f.events.slice(2))).toEqual([
      'create sub/b.md',
      'create sub/deep/c.md',
      'create sub/x.md',
    ]);
    expect(f.watcher.stats()).toEqual(before);
    expect(f.opens.get('sub')).toBe(2);
    expect(f.opens.get('sub/deep')).toBe(2);
    expect(f.errors).toEqual([]);
    expect(retryArmed(f.watcher)).toBe(false);
    f.events.length = 0;
    await write('sub/later.md');
    f.fire('sub', 'later.md');
    await f.watcher.whenIdle();
    expect(f.events).toEqual([{ type: 'create', path: 'sub/later.md' }]);
  });

  it("a re-read of a folder's identity that finds a link there is not taken as the same folder", async (ctx) => {
    // Decided before the spy exists.
    if (!(await canLink())) ctx.skip();
    await write('a.md');
    await write('sub/s.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    // The vault folder's next confirmation finds another identity than the recorded one (as after
    // a replacement), so it reads the identity twice more; between those two re-reads a link
    // takes the vault folder's place.
    // The first `lstat` of it answers with another file number.
    let rootLooks = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (
      p: unknown,
      ...rest: unknown[]
    ) => {
      if (path.resolve(String(p)) === root) {
        rootLooks += 1;
        if (rootLooks === 1) {
          const st = (await real(p, ...rest)) as BigIntStats;
          return Object.assign(Object.create(st), { ino: st.ino + 1n });
        }
        if (rootLooks === 3) {
          await fs.rename(root, `${root}-away`);
          await fs.symlink(`${root}-away`, root, 'junction');
        }
      }
      return real(p, ...rest);
    }) as never);
    try {
      f.fire('', 'a.md', 'rename');
      await f.watcher.whenIdle();
    } finally {
      spy.mockRestore();
    }
    expect(rootLooks).toBeGreaterThanOrEqual(3);
    // The vault path is no folder: the vault folder is lost, nothing read there is used.
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 2 });
    expect(codes(f)).toEqual(['ENOTDIR']);
    expect(f.events).toEqual([]);
    await fs.rm(root, { force: true });
    await fs.rename(`${root}-away`, root);
  });

  it("close() while a folder's identity is being re-read starts no further read", async () => {
    await write('a/n.md');
    const f = start({ retryMs: BY_HAND });
    await f.watcher.ready;
    // Another folder under the known name `a` (the old one moved aside, so it cannot hand its
    // file number on): a `change` event naming `a` makes the flush read its identity, find it
    // changed, and read it twice more.
    await fs.rename(path.join(root, 'a'), path.join(root, '.old-a'));
    await write('a/m.md');
    let looks = 0;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (path.resolve(String(p)) === path.join(root, 'a')) {
        looks += 1;
        if (looks === 2) f.watcher.close(); // during the first re-read
      }
      return real(p, ...rest);
    }) as never);
    const active = () => testView(f.watcher).active;
    try {
      f.fire('', 'a', 'change');
      // Until the job in flight has run out (after close(), whenIdle() does not wait for it).
      for (let i = 0; i < 400 && looks < 2; i++) await new Promise((res) => setTimeout(res, 5));
      const until = Date.now() + 5_000;
      while (active() > 0 && Date.now() < until) await new Promise((res) => setTimeout(res, 2));
    } finally {
      spy.mockRestore();
    }
    expect(active()).toBe(0);
    expect(looks).toBe(2);
    expect(f.events).toEqual([]);
  });

  it('a vault folder replaced while a subfolder answers gone is handled as a replaced root', async () => {
    await write('a.md');
    await write('sub/b.md');
    const f = start({ retryMs: 60_000 });
    await f.watcher.ready;
    await fs.rename(root, `${root}-away`);
    await write('c.md'); // a new vault folder, without `sub`
    f.fire('sub', 'b.md');
    await f.watcher.whenIdle();
    expect(sorted(f.events)).toEqual(['create c.md', 'delete a.md', 'delete sub/b.md']);
    expect(f.opens.get('')).toBe(2);
    expect(f.errors).toHaveLength(1);
    expect(isResumed(f.errors[0])).toBe(true);
    expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 0 });
  });

  it('a disk whose folder identity changes on every look: no loop, no delete, events still arrive', async () => {
    await write('a.md');
    await write('sub/b.md');
    let bump = 0n;
    const real = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: string, ...rest: unknown[]) => {
      const st = (await real(p, ...rest)) as { ino: unknown; isDirectory(): boolean };
      if (typeof st.ino === 'bigint' && st.isDirectory()) {
        bump += 1n;
        st.ino = (st.ino as bigint) + bump * 1_000_000n;
      }
      return st;
    }) as never);
    try {
      const f = start({ retryMs: 10 });
      await f.watcher.ready;
      f.fire('', 'sub');
      f.fire('', 'a.md');
      await f.watcher.whenIdle();
      f.fire('sub', 'b.md');
      await f.watcher.whenIdle();
      await write('sub/c.md');
      f.fire('sub', 'c.md');
      await f.watcher.whenIdle();
      expect(sorted(f.events)).toEqual(['create sub/c.md', 'update a.md', 'update sub/b.md']);
      expect(f.errors).toEqual([]);
      expect(f.opens.get('')).toBe(1);
      expect(f.opens.get('sub')).toBe(1);
      expect(f.watcher.stats()).toEqual({ mode: 'events', folders: 2, failed: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it('close() clears an armed retry timer', async () => {
    await write('bad/b.md');
    const f = start({ retryMs: 60_000 }, ['bad']);
    await f.watcher.ready;
    expect(retryArmed(f.watcher)).toBe(true);
    f.watcher.close();
    expect(retryArmed(f.watcher)).toBe(false);
  });

  it('close() during a running retry tick: nothing is reported afterwards', async () => {
    await write('bad/b.md');
    const failFor = ['bad'];
    const f = start({ retryMs: 10 }, failFor);
    await f.watcher.ready;
    const gate = gateFs('readdir', 'bad');
    try {
      await gate.waitReached();
      failFor.length = 0;
      await write('bad/c.md');
      const errors = f.errors.length;
      f.watcher.close();
      gate.release();
      // The tick that was running: wait until the job chain has really finished it.
      await testView(f.watcher).drained();
      expect(f.events).toEqual([]);
      expect(f.errors).toHaveLength(errors);
      expect(retryArmed(f.watcher)).toBe(false);
      expect([...f.closed].sort()).toEqual([...f.listeners.keys()].sort());
    } finally {
      gate.release();
      gate.spy.mockRestore();
    }
  });
});

describe('FolderWatcher (polling)', () => {
  it('reports create, change, delete and a new subfolder with a file', async () => {
    await write('seed.md');
    const events: ChangeEvent[] = [];
    const watcher = new FolderWatcher({
      root,
      pollMs: 100,
      onChange: (e) => events.push(e),
    });
    watchers.push(watcher);
    await watcher.ready;
    expect(watcher.stats()).toEqual({ mode: 'polling', folders: 1, failed: 0 });
    const has = (t: string, p: string) => () => events.some((e) => e.type === t && e.path === p);
    await write('a.md', 'one');
    await waitFor(has('create', 'a.md'));
    await write('a.md', 'one and more');
    await waitFor(has('update', 'a.md'));
    await fs.rm(path.join(root, 'a.md'));
    await waitFor(has('delete', 'a.md'));
    await write('sub/n.md');
    await waitFor(has('create', 'sub/n.md'));
    expect(watcher.stats().folders).toBe(2);
    expect(events.some((e) => e.path === 'seed.md')).toBe(false);
    // Four waits of up to 5 s each: the worst case of a failing run stays inside this timeout.
  }, 30_000);
});

describe('FolderWatcher (polling, a link at the vault path)', () => {
  it('the first pass that meets a link at the vault path reads nothing below it', async (ctx) => {
    if (!(await canLink())) ctx.skip();
    await write('n.md');
    await write('sub/s.md');
    const errors: unknown[] = [];
    const watcher = new FolderWatcher({
      root,
      pollMs: 3_600_000,
      onChange: () => undefined,
      onError: (e) => errors.push(e),
    });
    watchers.push(watcher);
    await watcher.ready;
    const pass = () => testView(watcher).pass();
    await fs.rename(root, `${root}-away`);
    await fs.symlink(`${root}-away`, root, 'junction');
    const looks = recordLooks();
    try {
      await pass();
      expect(looks.list()).toEqual(['lstat ']);
      expect(errors.map((e) => (e as NodeJS.ErrnoException).code)).toEqual(['ENOTDIR']);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 2 });
    } finally {
      looks.restore();
      await fs.rm(root, { force: true });
      await fs.rename(`${root}-away`, root);
    }
    await pass();
    expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 0 });
  });

  it('a pass after the vault folder was found lost looks at nothing below a link left there', async (ctx) => {
    // Decided before the spies exist.
    if (!(await canLink())) ctx.skip();
    await write('n.md');
    await write('sub/s.md');
    const watcher = new FolderWatcher({ root, pollMs: 3_600_000, onChange: () => undefined });
    watchers.push(watcher);
    await watcher.ready;
    const pass = () => testView(watcher).pass();
    // The vault folder moved away, a link to it left at its path.
    await fs.rename(root, `${root}-away`);
    await fs.symlink(`${root}-away`, root, 'junction');
    const looks: string[] = [];
    const record = (op: string) => (p: unknown) => {
      const rel = path.relative(root, String(p)).split(path.sep).join('/');
      looks.push(`${op} ${rel}`);
    };
    const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    const spies = [
      vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
        record('readdir')(p);
        return realReaddir(p, ...rest);
      }) as never),
      vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
        record('lstat')(p);
        return realLstat(p, ...rest);
      }) as never),
    ];
    try {
      await pass(); // its first look shows the vault path is no folder: lost
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 2 });
      looks.length = 0;
      await pass(); // lost: only the vault path itself is looked at
      expect(looks).toEqual(['lstat ']);
      expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 2 });
    } finally {
      for (const spy of spies) spy.mockRestore();
      await fs.rm(root, { force: true });
      await fs.rename(`${root}-away`, root);
    }
    // Back: the next pass finds it again.
    await pass();
    expect(watcher.stats()).toEqual({ mode: 'polling', folders: 2, failed: 0 });
  });
});

describe('FolderWatcher (polling, unreadable folder)', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps going past a folder whose entries cannot be read, and reports it once',
    async (ctx) => {
      await write('aa/a.md');
      await write('bad/x.md');
      await write('zz/n.md');
      await fs.chmod(path.join(root, 'bad'), 0o444);
      try {
        // Without search permission lstat on an entry fails with EACCES; skip where it does not.
        try {
          await fs.lstat(path.join(root, 'bad', 'x.md'));
          ctx.skip();
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EACCES') ctx.skip();
        }
        const events: ChangeEvent[] = [];
        const errors: unknown[] = [];
        const watcher = new FolderWatcher({
          root,
          pollMs: 30,
          onChange: (e) => events.push(e),
          onError: (e) => errors.push(e),
        });
        watchers.push(watcher);
        await watcher.ready;
        expect(watcher.stats().folders).toBe(4);
        await write('zz/later.md');
        await waitFor(() => events.some((e) => e.path === 'zz/later.md'));
        await write('zz/later2.md');
        await waitFor(() => events.some((e) => e.path === 'zz/later2.md'));
        expect(events.map((e) => `${e.type} ${e.path}`).sort()).toEqual([
          'create zz/later.md',
          'create zz/later2.md',
        ]);
        expect(errors).toHaveLength(1);
        expect((errors[0] as NodeJS.ErrnoException).code).toBe('EACCES');
      } finally {
        await fs.chmod(path.join(root, 'bad'), 0o755);
      }
    },
  );
});

describe('FolderWatcher (native)', () => {
  it('reports create, change and delete in a subfolder from real fs.watch events', async (ctx) => {
    await write('sub/seed.md');
    const events: ChangeEvent[] = [];
    const watcher = new FolderWatcher({ root, onChange: (e) => events.push(e) });
    watchers.push(watcher);
    try {
      await watcher.ready;
      skipWithoutFreeWatches(ctx, watcher.stats());
      // A retried canary proves the watch delivers before the real assertions run.
      const canaryDeadline = Date.now() + 5_000;
      let seen = false;
      for (let i = 0; Date.now() < canaryDeadline && !seen; i++) {
        const name = `sub/canary-${i}.md`;
        await write(name);
        const probe = Date.now() + 500;
        while (Date.now() < probe && !events.some((e) => e.path === name)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        seen = events.some((e) => e.path === name);
      }
      expect(seen).toBe(true);
      const has = (t: string) => () => events.some((e) => e.type === t && e.path === 'sub/real.md');
      await write('sub/real.md', 'v1');
      await waitFor(has('create'), 10_000);
      await write('sub/real.md', 'v2 longer');
      await waitFor(has('update'), 10_000);
      await fs.rm(path.join(root, 'sub', 'real.md'));
      await waitFor(has('delete'), 10_000);
    } finally {
      watcher.close();
    }
  }, 30_000);

  // Windows refuses to rename a folder that is being watched.
  it.skipIf(process.platform === 'win32')(
    'picks the vault folder up again after it was renamed away and back',
    async (ctx) => {
      await write('sub/seed.md');
      const events: ChangeEvent[] = [];
      const watcher = new FolderWatcher({ root, retryMs: 50, onChange: (e) => events.push(e) });
      watchers.push(watcher);
      let moveBack: () => Promise<void> = async () => {};
      try {
        await watcher.ready;
        skipWithoutFreeWatches(ctx, watcher.stats());
        await proveWatching({
          write: (name) => write(name),
          seen: (name) => events.some((e) => e.path === name),
          stats: () => watcher.stats(),
        });
        moveBack = await moveRootAway();
        // Linux reports the move on the root's own watch; other systems may not say anything.
        if (process.platform === 'linux') {
          await waitFor(() => watcher.stats().failed === watcher.stats().folders, 10_000);
        }
        await moveBack();
        await proveWatching({
          write: (name) => write(`sub/${name}`),
          seen: (name) => events.some((e) => e.path === `sub/${name}`),
          stats: () => watcher.stats(),
          ext: '.after.md',
        });
      } finally {
        await moveBack();
        watcher.close();
      }
    },
    30_000,
  );

  /** Starts a real watcher and waits, with a retried canary, until it delivers events; skips the
   *  test when it could not watch every folder (`skipWithoutFreeWatches`). The file's cleanup
   *  closes it either way. */
  async function startNative(ctx: TestContext, events: ChangeEvent[]): Promise<FolderWatcher> {
    const watcher = new FolderWatcher({ root, onChange: (e) => events.push(e) });
    watchers.push(watcher);
    await watcher.ready;
    skipWithoutFreeWatches(ctx, watcher.stats());
    await proveWatching({
      write: (name) => write(name),
      seen: (name) => events.some((e) => e.path === name),
      stats: () => watcher.stats(),
    });
    return watcher;
  }

  it('reports every file of a folder removed from disk while its watches are open', async (ctx) => {
    await write('gone/a.md');
    await write('gone/deep/b.md');
    const events: ChangeEvent[] = [];
    let watcher: FolderWatcher | undefined;
    try {
      watcher = await startNative(ctx, events);
      expect(watcher.stats().folders).toBe(3);
      await fs.rm(path.join(root, 'gone'), { recursive: true });
      const has = (p: string) => () => events.some((e) => e.type === 'delete' && e.path === p);
      await waitFor(has('gone/a.md'), 10_000);
      await waitFor(has('gone/deep/b.md'), 10_000);
      await waitFor(() => watcher?.stats().folders === 1, 10_000);
      expect(watcher.stats().folders).toBe(1);
    } finally {
      watcher?.close();
    }
  }, 30_000);

  it('watches a tree renamed into the vault from outside it', async (ctx) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'folder-watch-outside-'));
    const events: ChangeEvent[] = [];
    let watcher: FolderWatcher | undefined;
    try {
      await fs.mkdir(path.join(outside, 'in', 'sub'), { recursive: true });
      await fs.writeFile(path.join(outside, 'in', 'x.md'), 'x');
      await fs.writeFile(path.join(outside, 'in', 'sub', 'y.md'), 'y');
      watcher = await startNative(ctx, events);
      await fs.rename(path.join(outside, 'in'), path.join(root, 'in'));
      const has = (p: string) => () => events.some((e) => e.type === 'create' && e.path === p);
      // The folders moved in need watches of their own for the last step: check again.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !has('in/sub/y.md')()) {
        await new Promise((r) => setTimeout(r, 25));
      }
      skipWithoutFreeWatches(ctx, watcher.stats());
      await waitFor(has('in/x.md'), 10_000);
      await waitFor(has('in/sub/y.md'), 10_000);
      expect(watcher.stats().folders).toBe(3);
      await write('in/sub/z.md');
      await waitFor(has('in/sub/z.md'), 10_000);
    } finally {
      watcher?.close();
      await fs.rm(outside, { recursive: true, force: true });
    }
  }, 30_000);
});
