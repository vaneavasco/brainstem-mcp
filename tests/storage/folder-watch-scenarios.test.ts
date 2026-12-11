import { promises as fs, lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DirWatchHandle, WatchDir } from '../../src/storage/folder-watch.ts';
import { FolderWatcher } from '../../src/storage/folder-watch.ts';
import type { Folder } from '../../src/storage/folder-watch-state.ts';
import { invariantViolations, type WatchCounts } from './folder-watch-invariants.ts';

/**
 * Seeded scenarios for the folder watcher. Each one drives a watcher (a fake `watchDir`, real
 * temp folders) through a few dozen random steps of what a vault goes through: notes created,
 * edited, deleted and renamed, folders made and removed (dot names and the reserved name
 * included), events that name nothing or the wrong thing, watches that break or cannot be
 * opened, listings and `lstat`s that fail, and the vault folder moved away, replaced and moved
 * back; retry ticks (events mode) and passes (polling mode) are run by hand.
 *
 * The oracle is the disk, not an older version of the watcher:
 * - after every step, once the watcher is idle, every invariant of `invariantViolations` holds;
 * - at the end (the vault folder back, every failure switched off, ticks or passes until nothing
 *   is due), the files the watcher reported as present (its events replayed into a set over what
 *   it knew at the start) are the files on disk it should see, nothing counts in `failed`, the
 *   retry timer is not armed, and in events mode one watch is open per folder.
 *
 * It is a net under refactors of what no type enforces (the order of a pass's steps, when stamps
 * are taken and dropped, which folders a tick looks at). It does not catch the removal of any
 * single `goesOn`/`maySee` check after an `await`: the job chain runs one job at a time, so
 * nothing else changes the state while a job waits, and a job that loses the vault folder
 * itself ends in the same state with or without the check. Decisions come from the seed only
 * (no `Math.random`, no clock, nothing that depends on the order a disk lists names in); waits
 * are on the watcher's own idle signal, bounded.
 */

/** A dozen seeds per mode by default; `FOLDER_WATCH_SEEDS` runs more (a deeper local search). */
const SEEDS = Number(process.env.FOLDER_WATCH_SEEDS ?? 12);
/** Seeds run by default besides the first `SEEDS`, each for a case the first dozen miss: 103 and
 *  170 reach a flush that confirms a listing the reopening tick could not use (its stamps must go,
 *  F5). */
const EXTRA_SEEDS = [103, 170];
const STEPS = 40;
/** A tick or pass "by hand": the real timers never fire within a scenario. */
const BY_HAND = 3_600_000;
const POOL = ['a', 'b', 'a/c', 'a/c/d', 'b/e', '.hid', '_brainstem', 'a/.dot'];
const FILES = ['n0.md', 'n1.md', 'n2.md', 'x.txt'];

/** xorshift32: the same numbers for a seed on every machine. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

// The real functions, for the test's own looks at the disk: the failure rules apply only to the
// watcher's.
const realReaddir = fs.readdir.bind(fs) as (...a: unknown[]) => Promise<unknown>;
const realLstat = fs.lstat.bind(fs) as (...a: unknown[]) => Promise<unknown>;

/** A failure of the next `left` calls of `op` on the vault-relative path `rel`. */
interface Rule {
  rel: string;
  op: 'readdir' | 'lstat';
  code: string;
  left: number;
}

let base: string;
let canLink = true;

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'folder-watch-scenarios-')));
  // A link to a folder may need a privilege the machine does not grant: that one operation is
  // then left out (a junction on Windows needs none, but is probed all the same).
  try {
    await fs.mkdir(path.join(base, 'probe-target'));
    await fs.symlink(path.join(base, 'probe-target'), path.join(base, 'probe-link'), 'junction');
  } catch {
    canLink = false;
  }
  await fs.rm(path.join(base, 'probe-link'), { force: true });
  await fs.rm(path.join(base, 'probe-target'), { recursive: true, force: true });
  return () => fs.rm(base, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function exists(p: string): Promise<boolean> {
  try {
    await realLstat(p);
    return true;
  } catch {
    return false;
  }
}

/** The files under `root` the watcher should see: no dot name at any depth, not the reserved
 *  folder at the root, nothing behind a link. Vault-relative, forward slashes. */
async function visibleFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string) => {
    const abs = rel === '' ? root : path.join(root, ...rel.split('/'));
    const names = (await realReaddir(abs)) as string[];
    for (const name of names) {
      if (name.startsWith('.') || (rel === '' && name === '_brainstem')) continue;
      const child = rel === '' ? name : `${rel}/${name}`;
      const st = (await realLstat(path.join(abs, name))) as import('node:fs').Stats;
      if (st.isFile()) out.push(child);
      else if (st.isDirectory()) await walk(child);
    }
  };
  await walk('');
  return out.sort();
}

interface FakeHandle {
  listener: (type: string, name: string | null) => void;
  onError?: (error: unknown) => void;
  closed: boolean;
  abs: string;
  /** The folder the watch was opened on (its file number), as the OS binds a watch to it. */
  ino: bigint | null;
  /** The OS told this watch that its own folder went: it does once. */
  wentAway: boolean;
}

/** The file number of the folder at `abs`, or null when there is none. */
function inoOf(abs: string): bigint | null {
  try {
    const st = lstatSync(abs, { bigint: true });
    return st.isDirectory() ? st.ino : null;
  } catch {
    return null;
  }
}

async function scenario(seed: number, polling: boolean): Promise<void> {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const root = path.join(base, `${polling ? 'p' : 'e'}${seed}`);
  const away = `${root}-away`;
  await fs.mkdir(path.join(root, 'a', 'c'), { recursive: true });
  await fs.mkdir(path.join(root, 'b'));
  for (const f of ['n0.md', 'a/n1.md', 'a/c/n2.md', 'b/n0.md']) {
    await fs.writeFile(path.join(root, ...f.split('/')), 'seed');
  }

  let rules: Rule[] = [];
  const injected = (op: Rule['op'], p: unknown): Error | null => {
    const rel = path.relative(root, String(p)).split(path.sep).join('/');
    const rule = rules.find((x) => x.op === op && x.rel === rel && x.left > 0);
    if (!rule) return null;
    rule.left -= 1;
    return Object.assign(new Error(`injected ${rule.code}`), { code: rule.code });
  };
  vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    const e = injected('readdir', p);
    return e ? Promise.reject(e) : realReaddir(p, ...rest);
  }) as never);
  vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) => {
    const e = injected('lstat', p);
    return e ? Promise.reject(e) : realLstat(p, ...rest);
  }) as never);

  const failFor = new Set<string>();
  const handles = new Map<string, FakeHandle>();
  const counts: WatchCounts = { opens: new Map(), closes: new Map() };
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const watchDir: WatchDir = (abs, listener) => {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (failFor.has(rel)) throw Object.assign(new Error('no watch'), { code: 'ENOSPC' });
    bump(counts.opens, rel);
    const h: FakeHandle = { listener, closed: false, abs, ino: inoOf(abs), wentAway: false };
    handles.set(rel, h);
    const handle: DirWatchHandle = {
      on: (_event, l) => {
        h.onError = l;
      },
      close: () => {
        if (h.closed) return;
        h.closed = true;
        bump(counts.closes, rel);
      },
    };
    return handle;
  };
  const present = new Set(await visibleFiles(root));
  const log: string[] = [];
  const w = new FolderWatcher({
    root,
    watchDir,
    pollMs: polling ? BY_HAND : null,
    retryMs: BY_HAND,
    coalesceMs: 1,
    settleTicks: 3,
    onChange: (e) => {
      log.push(`${e.type} ${e.path}`);
      if (e.type === 'delete') present.delete(e.path);
      else present.add(e.path);
    },
    onError: (e) => log.push(`error ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`),
  });
  const internals = w as unknown as {
    retryTimer: NodeJS.Timeout | null;
    onRetryTimer(): void;
    pass(): Promise<void>;
  };
  const where = (step: string) => `seed ${seed} ${polling ? 'polling' : 'events'}, ${step}`;
  const idle = async (step: string) => {
    const done = await Promise.race([
      w.whenIdle().then(() => true),
      new Promise<boolean>((res) => setTimeout(() => res(false), 5_000)),
    ]);
    expect(done, `${where(step)}: idle`).toBe(true);
    expect(invariantViolations(w, counts), `${where(step)}\n${log.join('\n')}`).toEqual([]);
  };
  const tick = async () => {
    if (polling) {
      await internals.pass();
      return;
    }
    if (internals.retryTimer) clearTimeout(internals.retryTimer);
    internals.retryTimer = null;
    internals.onRetryTimer();
  };
  /** What the OS does for a watch whose own folder was removed, moved or replaced (its folder is
   *  no longer the one at its path): one event on that watch. Without it a watch on a folder
   *  that is gone would stay silent, which no system does. */
  const selfEvents = () => {
    for (const h of handles.values()) {
      if (h.closed || h.wentAway || inoOf(h.abs) === h.ino) continue;
      h.wentAway = true;
      h.listener('rename', null);
    }
  };
  const fire = (rel: string, name: string | null, type: 'rename' | 'change') => {
    const h = handles.get(rel);
    if (h && !h.closed) h.listener(type, name);
  };
  const parentOf = (d: string) => (d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '');
  const nameOf = (d: string) => d.slice(d.lastIndexOf('/') + 1);

  try {
    await w.ready;
    await idle('ready');
    let rootIs: 'here' | 'away' | 'link' | 'file' | 'other' = 'here';
    for (let i = 0; i < STEPS; i++) {
      const x = r();
      const dirs = [''];
      if (rootIs === 'here') {
        for (const d of POOL) if (await exists(path.join(root, ...d.split('/')))) dirs.push(d);
      }
      const folder = pick(dirs);
      const at = (name: string) => path.join(root, ...folder.split('/').filter(Boolean), name);
      let step: string;
      if (rootIs !== 'here' && x < 0.55) {
        if (rootIs === 'other') await fs.rm(root, { recursive: true, force: true });
        else await fs.rm(root, { force: true });
        await fs.rename(away, root);
        step = `vault folder back from ${rootIs}`;
        rootIs = 'here';
        fire('', pick(FILES), 'rename');
      } else if (rootIs === 'here' && x < 0.16) {
        const name = pick(FILES);
        await fs.writeFile(at(name), 'c'.repeat(1 + Math.floor(r() * 5)));
        step = `create ${folder}/${name}`;
        fire(folder, name, r() < 0.8 ? 'rename' : 'change');
      } else if (rootIs === 'here' && x < 0.28) {
        const name = pick(FILES);
        // Always to another size: an edit that keeps size and time is a documented limit.
        if (await exists(at(name)))
          await fs.appendFile(at(name), 'e'.repeat(1 + Math.floor(r() * 3)));
        step = `edit ${folder}/${name}`;
        fire(folder, name, r() < 0.7 ? 'change' : 'rename');
      } else if (rootIs === 'here' && x < 0.36) {
        const name = pick(FILES);
        await fs.rm(at(name), { force: true });
        step = `delete ${folder}/${name}`;
        fire(folder, name, 'rename');
      } else if (rootIs === 'here' && x < 0.42) {
        const from = pick(FILES);
        const to = pick(FILES);
        if (await exists(at(from))) await fs.rename(at(from), at(to));
        step = `rename ${folder}/${from} -> ${to}`;
        fire(folder, from, 'rename');
        if (r() < 0.5) fire(folder, to, 'rename');
      } else if (rootIs === 'here' && x < 0.5) {
        const d = pick(POOL);
        let written: string | null = null;
        if (await exists(path.join(root, ...parentOf(d).split('/').filter(Boolean)))) {
          await fs.mkdir(path.join(root, ...d.split('/')), { recursive: true });
          if (r() < 0.6) {
            written = pick(FILES);
            await fs.writeFile(path.join(root, ...d.split('/'), written), 'm');
          }
        }
        step = `mkdir ${d}${written ? ` with ${written}` : ''}`;
        fire(parentOf(d), nameOf(d), 'rename');
        // The folder may be there already, watched: the file is an event on its own watch.
        if (written) fire(d, written, 'rename');
      } else if (rootIs === 'here' && x < 0.55) {
        const d = pick(POOL);
        await fs.rm(path.join(root, ...d.split('/')), { recursive: true, force: true });
        step = `rmdir ${d}`;
        fire(parentOf(d), nameOf(d), 'rename');
        if (r() < 0.5) fire(d, null, 'rename');
      } else if (x < 0.6) {
        // Sorted: the order watches were opened in follows the order the disk lists names in.
        const open = [...handles]
          .filter(([, h]) => !h.closed)
          .map(([rel]) => rel)
          .sort();
        const rel = open.length > 0 ? pick(open) : null;
        step = `watch of ${rel} breaks`;
        if (rel !== null) {
          handles.get(rel)?.onError?.(Object.assign(new Error('broke'), { code: 'EBROKE' }));
        }
      } else if (x < 0.65) {
        const d = pick(['', ...POOL.slice(0, 5)]);
        if (failFor.has(d)) failFor.delete(d);
        else failFor.add(d);
        step = `watches of ${d} ${failFor.has(d) ? 'fail' : 'work'}`;
      } else if (x < 0.72) {
        const d = pick(['', ...POOL.slice(0, 5), 'n0.md', 'a/n1.md']);
        const rule: Rule = {
          rel: d,
          op: r() < 0.6 ? 'readdir' : 'lstat',
          // Not ENOENT for a file: an `lstat` that calls a file gone while it is there, with no
          // event before or after, is a disk lying, not a vault changing; the watcher believes
          // it (drops the file) and has nothing that would list that folder again.
          code: pick(d.endsWith('.md') ? ['EIO', 'EIO', 'EACCES'] : ['EIO', 'ENOENT', 'EACCES']),
          left: r() < 0.5 ? 1 : 1 + Math.floor(r() * 6),
        };
        rules.push(rule);
        step = `${rule.op} of ${d} fails ${rule.code} x${rule.left}`;
        if (r() < 0.5) fire(parentOf(d), nameOf(d) || null, 'rename');
      } else if (x < 0.85) {
        step = polling ? 'pass' : 'tick';
        await tick();
      } else if (rootIs === 'here' && x < 0.93) {
        const kinds = canLink
          ? (['away', 'link', 'file', 'other'] as const)
          : (['away', 'file', 'other'] as const);
        const kind = pick(kinds);
        await fs.rename(root, away);
        if (kind === 'link') await fs.symlink(away, root, 'junction');
        if (kind === 'file') await fs.writeFile(root, 'not a folder');
        if (kind === 'other') {
          await fs.mkdir(path.join(root, 'b'), { recursive: true });
          await fs.writeFile(path.join(root, 'other.md'), 'o');
        }
        rootIs = kind;
        step = `vault folder -> ${kind}`;
        fire('', pick(FILES), 'rename');
        if (r() < 0.5) fire('a', null, 'rename');
      } else {
        const d = pick(['', ...POOL.slice(0, 5)]);
        const named = r() < 0.3 ? null : pick(FILES);
        const type = r() < 0.5 ? 'change' : 'rename';
        step = `spurious ${type} on ${d} naming ${named}`;
        fire(d, named, type);
      }
      log.push(`-- ${i} ${step}`);
      selfEvents();
      await idle(`${i} ${step}`);
    }
    // The end: the vault folder back, every failure switched off, then ticks (passes) until
    // nothing is due and the timer is not armed, bounded.
    if (rootIs === 'other') await fs.rm(root, { recursive: true, force: true });
    else if (rootIs !== 'here') await fs.rm(root, { force: true });
    rules = [];
    failFor.clear();
    if (rootIs !== 'here') {
      await fs.rename(away, root);
      // As the step that moves it back: events mode notices a vault folder swapped back only
      // through its watch (a documented limit), so its watch reports something.
      fire('', 'n0.md', 'rename');
      selfEvents();
      await idle('vault folder back at the end');
    }
    for (let k = 0; k < 6; k++) {
      await tick();
      await idle(`end ${k}`);
      if (!polling && internals.retryTimer === null && w.stats().failed === 0) break;
      if (polling && k >= 1) break;
    }
    const folders = (w as unknown as { folders: Map<string, Folder> }).folders;
    const state = [...folders.values()].map(
      (f) => `${f.rel || '(vault)'}: ${f.watch.kind} ${f.listing} [${[...f.files].join(' ')}]`,
    );
    const detail = `${where('end')}\n${log.join('\n')}\n-- the watcher's folders\n${state.join('\n')}`;
    expect([...present].sort(), detail).toEqual(await visibleFiles(root));
    const stats = w.stats();
    expect(stats.failed, detail).toBe(0);
    if (!polling) {
      expect(internals.retryTimer, detail).toBeNull();
      const open = [...handles.values()].filter((h) => !h.closed).length;
      expect(open, detail).toBe(stats.folders);
    }
  } finally {
    w.close();
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(away, { recursive: true, force: true });
  }
}

describe('FolderWatcher, seeded scenarios against the disk and the invariants', () => {
  for (const polling of [false, true]) {
    const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);
    // Seeds found by a deeper run that reach a case the first dozen do not, kept by default.
    for (const extra of EXTRA_SEEDS) if (!seeds.includes(extra)) seeds.push(extra);
    for (const seed of seeds) {
      it(`${polling ? 'polling' : 'events'} mode, seed ${seed}`, async () => {
        await scenario(seed, polling);
      });
    }
  }
});
