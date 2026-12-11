import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import win32 from 'node:path/win32';
import { describe, expect, it } from 'vitest';
import {
  osWatchDir,
  sharedWatchDir,
  type WatchTree,
} from '../../src/storage/folder-watch-shared.ts';
import type { DirWatchHandle } from '../../src/storage/folder-watch-state.ts';
import { defaultWatchDir } from '../../src/storage/folder-watch-watches.ts';
import { proveWatching } from '../helpers/watch-ready.ts';

/** One OS watch the fake opened: what it was opened on, its listener, its error listeners, and
 *  how many times it was closed. `emit`/`fail` are what the OS does on it. */
interface FakeOsWatch {
  absRoot: string;
  emit: (eventType: string, filename: string | null) => void;
  fail: (error: unknown) => void;
  closes: number;
}

/** A fake `WatchTree`: records every OS watch it opens; `refuse` makes the next opens throw. */
function fakeTree(opts: { refuse?: () => unknown; closeThrows?: boolean } = {}): {
  watchTree: WatchTree;
  opened: FakeOsWatch[];
} {
  const opened: FakeOsWatch[] = [];
  const watchTree: WatchTree = (absRoot, listener) => {
    const refusal = opts.refuse?.();
    if (refusal !== undefined) throw refusal;
    const errorListeners: ((error: unknown) => void)[] = [];
    const watch: FakeOsWatch = {
      absRoot,
      emit: (eventType, filename) => listener(eventType, filename),
      fail: (error) => {
        for (const l of [...errorListeners]) l(error);
      },
      closes: 0,
    };
    opened.push(watch);
    const handle: DirWatchHandle = {
      on: (_event, l) => {
        errorListeners.push(l);
      },
      close: () => {
        watch.closes += 1;
        if (opts.closeThrows) throw new Error('close failed');
      },
    };
    return handle;
  };
  return { watchTree, opened };
}

const ROOT = 'C:\\vault';
const at = (...rel: string[]) => win32.join(ROOT, ...rel);

/** A listener that records what it gets, `name` or `-` for an event without a name. */
function recorder(): { got: string[]; listener: (type: string, name: string | null) => void } {
  const got: string[] = [];
  return { got, listener: (type, name) => got.push(`${type} ${name ?? '-'}`) };
}

function setup(opts: Parameters<typeof fakeTree>[0] & { foldCase?: boolean } = {}) {
  const { watchTree, opened } = fakeTree(opts);
  const watchDir = sharedWatchDir({
    root: ROOT,
    watchTree,
    path: win32,
    ...(opts.foldCase === undefined ? {} : { foldCase: opts.foldCase }),
  });
  return { watchDir, opened };
}

describe('sharedWatchDir: one recursive OS watch for every folder', () => {
  it('R1: the first registration opens the OS watch on the vault folder before it returns; the next ones share it', () => {
    const { watchDir, opened } = setup();
    watchDir(at('a'), () => {});
    expect(opened.map((w) => w.absRoot)).toEqual([ROOT]);
    watchDir(ROOT, () => {});
    watchDir(at('a', 'b'), () => {});
    expect(opened).toHaveLength(1);
  });

  it('R1: an OS watch that cannot be opened makes the call throw that error and registers nothing', () => {
    const refusal = Object.assign(new Error('no watch'), { code: 'ENOSPC' });
    let refuse = true;
    const { watchDir, opened } = setup({ refuse: () => (refuse ? refusal : undefined) });
    const first = recorder();
    expect(() => watchDir(at('a'), first.listener)).toThrow(refusal);
    expect(opened).toHaveLength(0);
    refuse = false;
    const second = recorder();
    watchDir(at('a'), second.listener);
    expect(opened).toHaveLength(1);
    opened[0]?.emit('rename', 'a\\n.md');
    expect(first.got).toEqual([]);
    expect(second.got).toEqual(['rename n.md']);
  });

  it('R2: close() removes its registration and is harmless repeated; the last one closes the OS watch', () => {
    const { watchDir, opened } = setup();
    const one = recorder();
    const two = recorder();
    const h1 = watchDir(at('a'), one.listener);
    const h2 = watchDir(ROOT, two.listener);
    h1.close();
    h1.close();
    expect(opened[0]?.closes).toBe(0);
    opened[0]?.emit('change', 'a\\n.md');
    opened[0]?.emit('change', 'n.md');
    expect(one.got).toEqual([]);
    expect(two.got).toEqual(['change n.md']);
    h2.close();
    expect(opened[0]?.closes).toBe(1);
    h2.close();
    h1.close();
    expect(opened[0]?.closes).toBe(1);
    // Nothing is open now: the next registration opens a new OS watch.
    watchDir(ROOT, () => {});
    expect(opened).toHaveLength(2);
  });

  it('R2: a close of the OS watch that throws is swallowed', () => {
    const { watchDir, opened } = setup({ closeThrows: true });
    const handle = watchDir(ROOT, () => {});
    expect(() => handle.close()).not.toThrow();
    expect(opened[0]?.closes).toBe(1);
  });

  it('R2: the same folder registered twice gets two registrations, both served', () => {
    const { watchDir, opened } = setup();
    const one = recorder();
    const two = recorder();
    const h1 = watchDir(at('a'), one.listener);
    watchDir(at('a'), two.listener);
    opened[0]?.emit('rename', 'a\\n.md');
    expect(one.got).toEqual(['rename n.md']);
    expect(two.got).toEqual(['rename n.md']);
    h1.close();
    expect(opened[0]?.closes).toBe(0);
    opened[0]?.emit('rename', 'a\\m.md');
    expect(one.got).toEqual(['rename n.md']);
    expect(two.got).toEqual(['rename n.md', 'rename m.md']);
  });

  it('R3: a file in the vault folder goes to the vault folder under its name', () => {
    const { watchDir, opened } = setup();
    const vault = recorder();
    const a = recorder();
    watchDir(ROOT, vault.listener);
    watchDir(at('a'), a.listener);
    opened[0]?.emit('rename', 'n.md');
    expect(vault.got).toEqual(['rename n.md']);
    expect(a.got).toEqual([]);
  });

  it('R3: a file two levels down goes to its own folder under its bare name, to no other', () => {
    const { watchDir, opened } = setup();
    const vault = recorder();
    const a = recorder();
    const ab = recorder();
    watchDir(ROOT, vault.listener);
    watchDir(at('a'), a.listener);
    watchDir(at('a', 'b'), ab.listener);
    opened[0]?.emit('change', 'a\\b\\n.md');
    expect(ab.got).toEqual(['change n.md']);
    expect(a.got).toEqual([]);
    expect(vault.got).toEqual([]);
  });

  it("R3: a folder's own event goes to its parent, under the folder's name", () => {
    const { watchDir, opened } = setup();
    const a = recorder();
    const ab = recorder();
    watchDir(at('a'), a.listener);
    watchDir(at('a', 'b'), ab.listener);
    opened[0]?.emit('rename', 'a\\b');
    expect(a.got).toEqual(['rename b']);
    expect(ab.got).toEqual([]);
  });

  it('R3: a folder path whose letter case differs between the event and the registration still matches', () => {
    const { watchDir, opened } = setup();
    const ab = recorder();
    watchDir(win32.join('C:\\Vault', 'Projects', 'Year'), ab.listener);
    opened[0]?.emit('rename', 'projects\\YEAR\\Note.md');
    expect(ab.got).toEqual(['rename Note.md']);
  });

  it('R3: with foldCase off, a folder path in another letter case does not match', () => {
    const { watchDir, opened } = setup({ foldCase: false });
    const ab = recorder();
    watchDir(at('Projects'), ab.listener);
    opened[0]?.emit('rename', 'projects\\Note.md');
    expect(ab.got).toEqual([]);
    opened[0]?.emit('rename', 'Projects\\Note.md');
    expect(ab.got).toEqual(['rename Note.md']);
  });

  it("R3: a folder whose name is a prefix of another's does not get the other's events", () => {
    const { watchDir, opened } = setup();
    const a = recorder();
    const ab = recorder();
    watchDir(at('a'), a.listener);
    watchDir(at('ab'), ab.listener);
    opened[0]?.emit('rename', 'ab\\n.md');
    expect(a.got).toEqual([]);
    expect(ab.got).toEqual(['rename n.md']);
    opened[0]?.emit('rename', 'a\\m.md');
    expect(a.got).toEqual(['rename m.md']);
    expect(ab.got).toEqual(['rename n.md']);
  });

  it('R4: an event in a folder nobody registered is dropped, and not delivered to its parent', () => {
    const { watchDir, opened } = setup();
    const vault = recorder();
    const a = recorder();
    watchDir(ROOT, vault.listener);
    watchDir(at('a'), a.listener);
    opened[0]?.emit('rename', 'a\\b\\n.md');
    opened[0]?.emit('change', '.obsidian\\workspace.json');
    opened[0]?.emit('rename', 'a\\b\\c\\n.md');
    expect(a.got).toEqual([]);
    expect(vault.got).toEqual([]);
  });

  it('R5: an event without a file name reaches every registration, without a name', () => {
    const { watchDir, opened } = setup();
    const vault = recorder();
    const a = recorder();
    const again = recorder();
    const ab = recorder();
    watchDir(ROOT, vault.listener);
    watchDir(at('a'), a.listener);
    watchDir(at('a'), again.listener);
    watchDir(at('a', 'b'), ab.listener);
    opened[0]?.emit('rename', null);
    for (const r of [vault, a, again, ab]) expect(r.got).toEqual(['rename -']);
  });

  it("R6: an error of the OS watch closes it and empties the registry, then reaches every registration's error listeners", () => {
    const { watchDir, opened } = setup();
    const errors: string[] = [];
    const a = recorder();
    const vault = recorder();
    const ha = watchDir(at('a'), a.listener);
    const hv = watchDir(ROOT, vault.listener);
    const boom = new Error('EPERM watch');
    let osClosesSeenByListener = -1;
    ha.on('error', (error) => {
      osClosesSeenByListener = opened[0]?.closes ?? -1;
      errors.push(`a ${(error as Error).message}`);
    });
    hv.on('error', (error) => errors.push(`vault ${(error as Error).message}`));
    opened[0]?.fail(boom);
    expect(errors.sort()).toEqual(['a EPERM watch', 'vault EPERM watch']);
    expect(osClosesSeenByListener).toBe(1); // closed before any listener was called
    // The old OS watch is forgotten: what it still says reaches no one.
    opened[0]?.emit('rename', 'a\\n.md');
    expect(a.got).toEqual([]);
    // Closing the old registrations is harmless and closes nothing more.
    ha.close();
    hv.close();
    expect(opened[0]?.closes).toBe(1);
  });

  it('R6: a registration made after the error, even from inside an error listener, opens a second OS watch that the old registrations get nothing from', () => {
    const { watchDir, opened } = setup();
    const old = recorder();
    const fresh = recorder();
    const keep = recorder();
    const ha = watchDir(at('a'), old.listener);
    watchDir(ROOT, keep.listener);
    ha.on('error', () => {
      watchDir(at('a'), fresh.listener);
    });
    opened[0]?.fail(new Error('broke'));
    expect(opened).toHaveLength(2);
    expect(opened[1]?.absRoot).toBe(ROOT);
    opened[1]?.emit('rename', 'a\\n.md');
    opened[1]?.emit('rename', 'n.md');
    opened[1]?.emit('rename', null);
    expect(fresh.got).toEqual(['rename n.md', 'rename -']);
    expect(old.got).toEqual([]);
    expect(keep.got).toEqual([]);
  });

  it('R7: after close() nothing is delivered to a registration: no named event, no nameless one, no error', () => {
    const { watchDir, opened } = setup();
    const closed = recorder();
    const errors: unknown[] = [];
    const h = watchDir(at('a'), closed.listener);
    h.on('error', (error) => errors.push(error));
    watchDir(at('a'), () => {}); // keeps the OS watch open
    h.close();
    opened[0]?.emit('rename', 'a\\n.md');
    opened[0]?.emit('rename', null);
    opened[0]?.fail(new Error('broke'));
    expect(closed.got).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('R7: a registration closed while an event is being delivered does not get that event', () => {
    const { watchDir, opened } = setup();
    const second = recorder();
    let h2: DirWatchHandle | null = null;
    watchDir(at('a'), () => h2?.close());
    h2 = watchDir(at('a'), second.listener);
    opened[0]?.emit('rename', 'a\\n.md');
    opened[0]?.emit('rename', null);
    expect(second.got).toEqual([]);
  });

  it('a listener that throws does not keep the event from the registrations after it; the first error comes out', () => {
    const { watchDir, opened } = setup();
    const first = new Error('first listener');
    const later: string[] = [];
    watchDir(at('a'), () => {
      throw first;
    });
    watchDir(at('a'), () => {
      throw new Error('second listener');
    });
    watchDir(at('a'), (type, name) => later.push(`${type} ${name ?? '-'}`));
    // R3: a named event
    expect(() => opened[0]?.emit('rename', 'a\\n.md')).toThrow(first);
    // R5: an event without a name
    expect(() => opened[0]?.emit('rename', null)).toThrow(first);
    expect(later).toEqual(['rename n.md', 'rename -']);
  });

  it('R6: an error listener that throws does not keep the error from the registrations after it; the first error comes out', () => {
    const { watchDir, opened } = setup();
    const first = new Error('first error listener');
    const got: string[] = [];
    const h1 = watchDir(at('a'), () => {});
    const h2 = watchDir(ROOT, () => {});
    const h3 = watchDir(at('b'), () => {});
    h1.on('error', () => {
      throw first;
    });
    h1.on('error', () => got.push('a, its second listener'));
    h2.on('error', () => {
      throw new Error('second error listener');
    });
    h3.on('error', (error) => got.push(`b ${(error as Error).message}`));
    expect(() => opened[0]?.fail(new Error('broke'))).toThrow(first);
    expect(got).toEqual(['a, its second listener', 'b broke']);
    expect(opened[0]?.closes).toBe(1);
  });
});

describe('osWatchDir', () => {
  it('on Windows hands out registrations of one shared OS watch', () => {
    const { watchTree, opened } = fakeTree();
    const watchDir = osWatchDir(ROOT, 'win32', watchTree);
    watchDir(ROOT, () => {});
    watchDir(path.join(ROOT, 'a'), () => {});
    expect(opened).toHaveLength(1);
  });

  it('elsewhere is one OS watch per folder (defaultWatchDir)', () => {
    expect(osWatchDir(ROOT, 'linux')).toBe(defaultWatchDir);
    expect(osWatchDir(ROOT, 'darwin', fakeTree().watchTree)).toBe(defaultWatchDir);
  });
});

describe('sharedWatchDir on the real OS watch', () => {
  // Linux is skipped: Node's recursive fs.watch there is no native recursive watch but one
  // inotify watch per folder that Node opens itself, which is what Linux keeps using anyway
  // (osWatchDir). Windows and macOS have a native recursive watch: this test shows what its
  // file names look like there, and that the registry routes them.
  it.skipIf(process.platform === 'linux')(
    "a file written in a sub-folder reaches that folder's registration under its bare name, and not the vault folder's",
    async () => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-shared-')));
      const sub = path.join(root, 'a');
      await fs.mkdir(sub);
      const watchDir = sharedWatchDir({ root });
      const atVault: (string | null)[] = [];
      const inA: (string | null)[] = [];
      const handles: DirWatchHandle[] = [];
      try {
        handles.push(watchDir(root, (_type, name) => atVault.push(name)));
        handles.push(watchDir(sub, (_type, name) => inA.push(name)));
        await proveWatching({
          write: (name) => fs.writeFile(path.join(sub, name), '# canary\n'),
          seen: (name) => inA.includes(name),
          stats: () => ({ vault: atVault, a: inA }),
        });
        const canaries = (names: (string | null)[]) =>
          names.filter((n) => n?.startsWith('canary-'));
        expect(canaries(atVault)).toEqual([]);
        for (const name of inA) {
          if (name !== null) expect(name, 'a bare name').not.toMatch(/[\\/]/);
        }
      } finally {
        for (const handle of handles) handle.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});
