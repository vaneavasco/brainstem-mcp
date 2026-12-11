import { promises as fs, lstatSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DirWatchHandle, WatchDir } from '../../src/storage/folder-watch.ts';
import { FolderWatcher, WATCH_RESUMED_CODE } from '../../src/storage/folder-watch.ts';
import { sharedWatchDir, type WatchTree } from '../../src/storage/folder-watch-shared.ts';
import { testView } from '../../src/storage/folder-watch-testing.ts';
import { invariantViolations, type WatchCounts } from './folder-watch-invariants.ts';

/**
 * Seeded scenarios for the folder watcher. Each one drives a watcher (a fake `watchDir`, real
 * temp folders) through a few dozen random steps of what a vault goes through: notes created,
 * edited, deleted and renamed, folders made and removed (dot names and the reserved name
 * included), events that name nothing or the wrong thing, watches that break or cannot be
 * opened, listings and `lstat`s that fail, and the vault folder moved away, replaced and moved
 * back; retry ticks (events mode) and passes (polling mode) are run by hand.
 *
 * About one step in three lands a second step in the middle of the job the first one starts:
 * one of the watcher's next few disk calls (which one comes from the seed, never from a clock) is
 * held before it reaches the disk, and while it is held the vault folder moves or is replaced, a
 * folder is removed, an event or a watch error arrives, or a retry tick is queued. Now and then a
 * whole tree is moved in at once and the job adding it is held on one of its own listings while
 * the vault folder moves away. A watch whose own folder went away gets what a system sends: an
 * event named with the folder's name, an error, or an event without a name. Every scenario ends
 * with `close()` in the middle of a job (some of them early, at a step of their own).
 *
 * The oracle is the disk and a record of what the watcher did, not an older version of it. Every
 * disk call the watcher makes through `readdir`, `lstat` and `watchDir` is recorded when it
 * starts, and so is every event it emits.
 * - After every step, once the watcher is idle, every invariant of `invariantViolations` holds.
 * - From a call that shows the vault path is no real folder (gone, a file, a link) until a call
 *   that shows a real folder there again, nothing below the vault path is listed, `lstat`-ed or
 *   watched, and nothing is emitted (`belowLostVault`): what keeps the watcher from reading
 *   through a link left at the vault's path.
 * - At the end (the vault folder back, every failure switched off, ticks or passes until nothing
 *   is due), the files the watcher reported as present (its events replayed into a set over what
 *   it knew at the start) are the files on disk it should see, nothing counts in `failed`, the
 *   retry timer is not armed, and in events mode one watch is open per folder. Every file a step
 *   changed (overwritten, appended to, replaced by a rename) that is still there has had a
 *   `create` or `update` emitted after its last change, except in a window ADR 0009 documents,
 *   each named where it is decided (`edited`, `unreported`).
 * - Once `close()` has returned and the work in flight has run out, no disk call starts, nothing
 *   is emitted, no watch is open and no timer is armed (the vault path check's included).
 *
 * Events mode runs twice: with one fake OS watch per folder, and with `sharedWatchDir` (the
 * Windows watch, folder-watch-shared.ts) between one fake recursive OS watch on the vault folder
 * and the watcher (`shared`). There the fake OS names what changed by its path relative to the
 * vault folder, for whatever is at that path when the event is made, and the registry routes it;
 * an event without a name, a break and a folder's own going away come from the one OS watch, as
 * it is the only one there is (see `fire`, `breakWatch`, `selfEvents`). The same invariants and
 * the same edit oracle hold, and the one OS watch is open exactly while a folder is registered.
 *
 * It is a net under refactors of what no type enforces: the order of a pass's steps, when stamps
 * are taken and dropped, which folders a tick looks at, and that what follows an `await` whose
 * result is not used is a step of `Gate.steps` (folder-watch-look.ts). Each listing the watcher
 * gets is sorted and then shuffled by the seed (`inSeedOrder`), so it does not depend on the disk
 * (ext4 lists in hash order, APFS and NTFS by name). A seed fixes the steps; given the same
 * sequence of disk calls, it also fixes which call is held and the order of every listing (both are
 * keyed on the call's number). It does not fix the timing of the real disk and of the 1 ms
 * coalescing timer against the test's own disk calls, so how events are batched into flushes, and
 * with it the sequence of calls, can differ between two runs of one seed (of 300 seeds per mode,
 * about one events-mode record in ten differed between two runs on one machine; none in polling
 * mode). The oracles do not depend on that batching. Waits are on real conditions, bounded; a held
 * call is released by the test, in a `finally` too.
 */

/** A dozen seeds per mode by default; `FOLDER_WATCH_SEEDS` runs more (a deeper local search). */
const SEEDS = Number(process.env.FOLDER_WATCH_SEEDS ?? 12);
/** Seeds run by default besides the first `SEEDS`, each for a case the first dozen miss (found
 *  by deeper runs with the protection in question removed, with listings in seed order):
 *  - 1177, 1379 (events): a flush confirms a listing the reopening tick could not use (its stamps
 *    must go, F4);
 *  - 668 (events): a link takes the vault path between a confirmation's two re-reads of its
 *    identity;
 *  - 77, 249 (events): the `lstat` before the vault folder's watch shows no folder (a one-time
 *    ENOENT; a link): lost there, nothing below it read;
 *  - 118 (events): close() while a watch is being opened (after its `lstat`, before `watchDir`);
 *  - 98 (events): close() while a broken watch's job takes its stamps;
 *  - 15 (polling): the vault folder found lost by a sub-folder's listing in the middle of its
 *    parent's reconcile (the steps after it check `below`, not only that the parent is tracked);
 *  - 957 (events): a known file of a folder compared by stamps, whose `lstat` failed before any
 *    stamp of it was recorded, edited, then found again (reported updated, not taken as its first
 *    stamp).
 */
const EXTRA_SEEDS = [15, 77, 98, 118, 249, 668, 1177, 1379, 957];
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

/** The test's own moves and removals of the vault folder, and its move of a staged tree, retried
 *  for a moment on EPERM/EBUSY (a virus scanner on Windows can hold a folder that was just
 *  renamed); never the watcher's. */
async function settled<T>(op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
      await new Promise((res) => setTimeout(res, 25));
    }
  }
}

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

/** One thing the watcher did, in the order it did it. `vault`: what a call on the vault path
 *  itself showed when it ended (`a folder` only from an `lstat`; `not a folder`: gone, a file
 *  or a link). */
interface Entry {
  kind: 'readdir' | 'lstat' | 'watchDir' | 'event' | 'vault' | 'report';
  rel: string;
  note?: string;
}

/**
 * The rule that keeps the watcher from reading through a link left at the vault's path: from the
 * call that shows the vault path is not a real folder until a call that shows a real folder there
 * again, nothing below it is listed, `lstat`-ed or watched, and nothing is emitted. One line per
 * breach.
 */
function belowLostVault(record: readonly Entry[]): string[] {
  const out: string[] = [];
  const show = (x: Entry) => `${x.kind} ${x.rel}${x.note ? ` (${x.note})` : ''}`;
  let lostAt = -1;
  record.forEach((e, i) => {
    if (e.kind === 'vault') lostAt = e.note === 'a folder' ? -1 : i;
    else if (lostAt >= 0 && (e.kind === 'event' || e.rel !== '')) {
      // With what led to it: the calls up to the one that showed the vault path is no folder.
      const before = record.slice(Math.max(0, lostAt - 3), lostAt + 1).map(show);
      out.push(`#${i} ${show(e)}, after #${lostAt}: ${before.join(' | ')}`);
    }
  });
  return out;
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

/**
 * The edits (`edits`: a file's content changed by a step, where the record stood then) of files
 * still there at the end that the watcher never reported: no `create` or `update` of the file was
 * emitted after its last change. One line each; empty: none. Outside a window found at the edit
 * itself, the windows of ADR 0009 that let an edit wait for the caller's reconcile, as they show
 * in the record after the edit:
 * - the vault path showed no folder ("A vault folder ... is lost ... what changed while it was
 *   gone was missed either way", failure model; reported, then WATCH_RESUMED);
 * - a listing or `lstat` of the file's own folder, or of the file itself, failed (injected):
 *   "events named while its listings failed are lost" (a flush batch in which such a listing is
 *   confirmed again reports WATCH_RESUMED), and an entry whose `lstat` fails keeps its state.
 * The window found at the edit when its folder's listing is unconfirmed holds only if a
 * WATCH_RESUMED follows the edit.
 */
const UNCONFIRMED = 'its listing is unconfirmed';

function unreported(
  record: readonly Entry[],
  edits: ReadonlyMap<string, { at: number; window: string | null }>,
  visible: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const dirOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
  for (const [rel, { at, window }] of edits) {
    if (!visible.has(rel)) continue;
    const after = record.slice(at);
    // An unconfirmed listing is a window only when the report that covers it follows the edit:
    // its WATCH_RESUMED (a failure still open at the end would count in `failed`, which the end
    // already requires to be 0). The watcher's own state alone does not exempt an edit.
    const resumed = after.some((e) => e.kind === 'report' && e.note === WATCH_RESUMED_CODE);
    if (window !== null && (window !== UNCONFIRMED || resumed)) continue;
    if (after.some((e) => e.kind === 'vault' && e.note === 'not a folder')) continue;
    if (after.some((e) => e.note === 'injected' && (e.rel === rel || e.rel === dirOf(rel))))
      continue;
    const told = after.some(
      (e) => e.kind === 'event' && e.rel === rel && (e.note === 'create' || e.note === 'update'),
    );
    if (!told) out.push(`${rel}: changed at record ${at}, never reported`);
  }
  return out;
}

/**
 * A listing as the watcher gets it: sorted by name, then shuffled by a generator of its own made
 * from the seed and the call's number. So the order is the same on every disk (ext4 lists in hash
 * order, APFS and NTFS by name), and the watcher's independence of the order is exercised too.
 */
function inSeedOrder(seed: number, call: number, listing: unknown): unknown {
  if (!Array.isArray(listing)) return listing;
  const nameOf = (x: unknown) => (typeof x === 'string' ? x : (x as { name: string }).name);
  const out = [...listing].sort((a, b) =>
    nameOf(a) < nameOf(b) ? -1 : nameOf(a) > nameOf(b) ? 1 : 0,
  );
  const g = rng(Math.imul(seed, 2_654_435_761) ^ Math.imul(call, 40_503));
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(g() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** `events`: one fake OS watch per folder; `polling`; `shared`: events mode over one fake
 *  recursive OS watch on the vault folder, handed out per folder by `sharedWatchDir`. */
type Variant = 'events' | 'polling' | 'shared';
const PREFIX: Record<Variant, string> = { events: 'e', polling: 'p', shared: 's' };

async function scenario(seed: number, variant: Variant): Promise<void> {
  const polling = variant === 'polling';
  const shared = variant === 'shared';
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const root = path.join(base, `${PREFIX[variant]}${seed}`);
  const away = `${root}-away`;
  await fs.mkdir(path.join(root, 'a', 'c'), { recursive: true });
  await fs.mkdir(path.join(root, 'b'));
  for (const f of ['n0.md', 'a/n1.md', 'a/c/n2.md', 'b/n0.md']) {
    await fs.writeFile(path.join(root, ...f.split('/')), 'seed');
  }

  let rules: Rule[] = [];
  const relOf = (p: unknown) => path.relative(root, String(p)).split(path.sep).join('/');
  const injected = (op: Rule['op'], rel: string): Error | null => {
    const rule = rules.find((x) => x.op === op && x.rel === rel && x.left > 0);
    if (!rule) return null;
    rule.left -= 1;
    return Object.assign(new Error(`injected ${rule.code}`), { code: rule.code });
  };
  // Everything the watcher does through its injected functions, in order: each disk call when it
  // starts, what each call on the vault path itself showed when it ended, and each event.
  const record: Entry[] = [];
  // A chosen disk call is held before it reaches the disk, so that a step lands in the middle of
  // the job that made it. Chosen by its number (from the seed), never by time; released by the
  // test, in a `finally` too.
  // From the held call on, every call waits (in order) until the release, and calls already on
  // their way to the disk (`inFlight`) are let finish before the step in the middle runs: what
  // the disk shows each call is then the same on every run.
  let calls = 0;
  let holdAt: number | null = null;
  let holding = false;
  let inFlight = 0;
  const waiting: (() => void)[] = [];
  let onHeld: (() => void) | null = null;
  const release = () => {
    holdAt = null;
    holding = false;
    for (const go of waiting.splice(0)) go();
  };
  const diskCall = async (
    op: Rule['op'],
    p: unknown,
    real: () => Promise<unknown>,
  ): Promise<unknown> => {
    const rel = relOf(p);
    const entry: Entry = { kind: op, rel };
    record.push(entry);
    calls += 1;
    const n = calls;
    if (holdAt === calls) {
      holdAt = null;
      holding = true;
      onHeld?.();
    }
    if (holding) await new Promise<void>((go) => waiting.push(go));
    const e = injected(op, rel);
    try {
      if (e) {
        entry.note = 'injected';
        throw e;
      }
      inFlight += 1;
      const result = await real().finally(() => {
        inFlight -= 1;
      });
      if (rel === '' && op === 'lstat') {
        const isDir = (result as { isDirectory(): boolean }).isDirectory();
        record.push({ kind: 'vault', rel, note: isDir ? 'a folder' : 'not a folder' });
      }
      return op === 'readdir' ? inSeedOrder(seed, n, result) : result;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (rel === '' && (code === 'ENOENT' || code === 'ENOTDIR')) {
        record.push({ kind: 'vault', rel, note: 'not a folder' });
      }
      throw error;
    }
  };
  vi.spyOn(fs, 'readdir').mockImplementation(((p: unknown, ...rest: unknown[]) =>
    diskCall('readdir', p, () => realReaddir(p, ...rest))) as never);
  vi.spyOn(fs, 'lstat').mockImplementation(((p: unknown, ...rest: unknown[]) =>
    diskCall('lstat', p, () => realLstat(p, ...rest))) as never);

  const failFor = new Set<string>();
  const handles = new Map<string, FakeHandle>();
  const counts: WatchCounts = { opens: new Map(), closes: new Map() };
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  // The shared variant's fake OS: one recursive watch on the vault folder at a time (`tree`, the
  // last one opened; `osWatches`, every one). While `failFor` holds any path the system refuses it,
  // as it refuses a per-folder watch for a path in `failFor`.
  interface FakeTree {
    listener: (type: string, name: string | null) => void;
    onError?: (error: unknown) => void;
    closed: boolean;
  }
  const osWatches: FakeTree[] = [];
  let tree: FakeTree | null = null;
  const watchTree: WatchTree = (_absRoot, listener) => {
    if (failFor.size > 0) throw Object.assign(new Error('no watch'), { code: 'ENOSPC' });
    const t: FakeTree = { listener, closed: false };
    osWatches.push(t);
    tree = t;
    return {
      on: (_event, l) => {
        t.onError = l;
      },
      close: () => {
        t.closed = true;
      },
    };
  };
  const registry = shared ? sharedWatchDir({ root, watchTree }) : null;
  const liveTree = (): FakeTree | null => (tree && !tree.closed ? tree : null);
  const watchDir: WatchDir = (abs, listener) => {
    const rel = relOf(abs);
    record.push({ kind: 'watchDir', rel });
    // Shared: a registration, which throws only when the one OS watch had to be opened and
    // could not be.
    const inner = registry ? registry(abs, listener) : null;
    if (!registry && failFor.has(rel)) {
      throw Object.assign(new Error('no watch'), { code: 'ENOSPC' });
    }
    bump(counts.opens, rel);
    const h: FakeHandle = { listener, closed: false, abs, ino: inoOf(abs), wentAway: false };
    handles.set(rel, h);
    const handle: DirWatchHandle = {
      on: (event, l) => {
        h.onError = l;
        inner?.on(event, l);
      },
      close: () => {
        if (h.closed) return;
        h.closed = true;
        bump(counts.closes, rel);
        inner?.close();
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
    firstRetryMs: BY_HAND,
    coalesceMs: 1,
    settleTicks: 3,
    onChange: (e) => {
      log.push(`${e.type} ${e.path}`);
      record.push({ kind: 'event', rel: e.path, note: e.type });
      if (e.type === 'delete') present.delete(e.path);
      else present.add(e.path);
    },
    onError: (e) => {
      const said = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
      log.push(`error ${said}`);
      record.push({ kind: 'report', rel: '', note: said });
    },
  });
  const internals = testView(w);
  // Decisions about stepping into a running job come from a second stream, so the steps the
  // first one picks stay what they were for every seed.
  const r2 = rng(seed * 7919 + 17);
  const pick2 = <T>(xs: readonly T[]): T => xs[Math.floor(r2() * xs.length)] as T;
  // A third stream for the trees moved in and the form of the system's own event, so the first
  // two decide what they decided before.
  const r3 = rng(seed * 104_729 + 31);
  const pick3 = <T>(xs: readonly T[]): T => xs[Math.floor(r3() * xs.length)] as T;
  // A fourth for the vault path check (events mode), as a step and in the middle of a job.
  const r4 = rng(seed * 15_485_863 + 7);
  const where = (step: string) => `seed ${seed} ${variant}, ${step}`;
  /** Shared variant: what is wrong with the fake OS watches, one line each (empty: nothing). At
   *  most one is open, and one is open exactly while a folder is registered. */
  const treeViolations = (): string[] => {
    if (!shared) return [];
    const open = osWatches.filter((t) => !t.closed).length;
    const registered = openWatches().length > 0;
    const out: string[] = [];
    if (open > 1) out.push(`${open} OS watches open`);
    if (registered !== (open === 1)) {
      out.push(`${open} OS watch(es) open with ${openWatches().length} folder(s) registered`);
    }
    return out;
  };
  const idle = async (step: string) => {
    const done = await Promise.race([
      w.whenIdle().then(() => true),
      new Promise<boolean>((res) => setTimeout(() => res(false), 5_000)),
    ]);
    expect(done, `${where(step)}: idle`).toBe(true);
    expect(invariantViolations(w, counts), `${where(step)}\n${log.join('\n')}`).toEqual([]);
    expect(belowLostVault(record), `${where(step)}\n${log.join('\n')}`).toEqual([]);
    expect(treeViolations(), `${where(step)}\n${log.join('\n')}`).toEqual([]);
  };
  /** A retry tick (events mode: queued on the job chain) or a pass (polling: the promise of the
   *  pass itself, which is not on the chain). */
  const tick = (): Promise<void> => {
    if (polling) return internals.pass();
    internals.fireRetry();
    return Promise.resolve();
  };
  /** What the OS does for a watch whose own folder was removed, moved or replaced (its folder is
   *  no longer the one at its path): one event on that watch. Without it a watch on a folder
   *  that is gone would stay silent, which no system does. */
  // It comes in one of three forms, from the seed: named with the folder's own name (Linux), an
  // error of the watch (Windows), or without a name. All three lead to a listing. Shared: the one
  // OS watch names the folder by its path (its parent hears of it), or fails (every folder hears
  // of it), or sends an event without a name (to every folder); the vault folder has no path
  // relative to itself, so its named form is the nameless one.
  const selfEvents = () => {
    for (const [rel, h] of [...handles].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (h.closed || h.wentAway || inoOf(h.abs) === h.ino) continue;
      h.wentAway = true;
      const form = pick3(['named', 'error', 'nameless'] as const);
      const gone = () =>
        Object.assign(new Error('the watched folder went away'), { code: 'EPERM' });
      if (shared) {
        if (form === 'named' && rel !== '') fire(parentOf(rel), nameOf(rel), 'rename');
        else if (form === 'error') liveTree()?.onError?.(gone());
        else fire(rel, null, 'rename');
      } else if (form === 'named') {
        h.listener('rename', rel === '' ? path.basename(root) : nameOf(rel));
      } else if (form === 'error') h.onError?.(gone());
      else h.listener('rename', null);
    }
  };
  /** An event the OS makes for `name` in the folder at `rel` (null: one without a name). Shared:
   *  the one OS watch names it by its path relative to the vault folder. */
  const fire = (rel: string, name: string | null, type: 'rename' | 'change') => {
    if (shared) {
      const osName = name === null ? null : path.join(...rel.split('/').filter(Boolean), name);
      liveTree()?.listener(type, osName);
      return;
    }
    const h = handles.get(rel);
    if (h && !h.closed) h.listener(type, name);
  };
  /** The watch of `rel` breaks. Shared: the one OS watch breaks, under every folder. */
  const breakWatch = (rel: string) => {
    const broke = Object.assign(new Error('broke'), { code: 'EBROKE' });
    if (shared) liveTree()?.onError?.(broke);
    else handles.get(rel)?.onError?.(broke);
  };
  /** The last change of content of each file a step changed (overwritten, appended to, or
   *  replaced by a rename): where the record stood then, and the documented window, if any, that
   *  lets its report wait for the caller's reconcile. Checked at the end (`unreported`). */
  const edits = new Map<string, { at: number; window: string | null }>();
  /** Called right after a step changed the content of `rel`, a file that was there before, and
   *  before the step's events: `named` says whether they name it. */
  const edited = async (rel: string, named: boolean) => {
    const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const name = rel.slice(dir === '' ? 0 : dir.length + 1);
    const h = handles.get(dir);
    let window: string | null = null;
    // ADR 0009, "When a change waits for the timed reconcile": "in a folder compared by stamps
    // (no watch, or polling mode), an edit that keeps both the size and the modification time,
    // to the resolution the disk keeps" (two writes within one tick of the disk's clock).
    const recorded = internals.folders.get(dir)?.stamps?.get(name);
    if (recorded !== undefined) {
      const abs = path.join(root, ...rel.split('/'));
      const st = (await realLstat(abs, { bigint: !polling })) as {
        size: unknown;
        mtimeMs: unknown;
        mtimeNs?: unknown;
      };
      if (`${st.size}:${polling ? st.mtimeMs : st.mtimeNs}` === recorded) {
        window = 'the same size and time as recorded';
      }
    }
    // ADR 0009, "When a change waits for the timed reconcile": "an event the system dropped
    // without an error". A watched folder learns of an edit only from an event naming it.
    if (!polling && !named && h && !h.closed) window = 'its event was dropped';
    // ADR 0009, failure model: while the vault folder is lost nothing is emitted, and the tick
    // that finds it again reports WATCH_RESUMED ("what changed while it was gone was missed").
    if (internals.rootLost) window = 'the vault folder is lost';
    // ADR 0009, failure model: a folder whose listing failed or could not be confirmed (its own
    // listing, or its confirmation, which an error at the vault path can fail too) loses what
    // happens in it until a listing is confirmed again, and that listing reports WATCH_RESUMED
    // ("events named while its listings failed are lost"; with no watch, no stamps were taken).
    const listing = internals.folders.get(dir)?.listing;
    if (window === null && (listing === 'stale' || listing === 'unlistedFailed')) {
      window = UNCONFIRMED;
    }
    edits.set(rel, { at: record.length, window });
  };
  /** Appends to a file of `dir` (chosen by `r4`) and records the edit; null when `dir` holds no
   *  file the watcher should see. */
  const editUnwatched = async (dir: string): Promise<string | null> => {
    const abs = dir === '' ? root : path.join(root, ...dir.split('/'));
    let names: string[];
    try {
      names = ((await realReaddir(abs)) as string[]).filter((n) => FILES.includes(n)).sort();
    } catch {
      return null;
    }
    if (names.length === 0) return null;
    const name = names[Math.floor(r4() * names.length)] as string;
    const rel = dir === '' ? name : `${dir}/${name}`;
    await fs.appendFile(path.join(abs, name), 'u'.repeat(1 + Math.floor(r4() * 3)));
    await edited(rel, false);
    return `edit ${rel} (its folder has no watch)`;
  };
  const parentOf = (d: string) => (d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : '');
  const nameOf = (d: string) => d.slice(d.lastIndexOf('/') + 1);
  const openWatches = () =>
    [...handles]
      .filter(([, h]) => !h.closed)
      .map(([rel]) => rel)
      .sort(); // the order watches were opened in follows the order the disk lists names in
  let rootIs: 'here' | 'away' | 'link' | 'file' | 'other' = 'here';
  const moveVaultAway = async (kind: 'away' | 'link' | 'file' | 'other') => {
    await settled(() => fs.rename(root, away));
    if (kind === 'link') await fs.symlink(away, root, 'junction');
    if (kind === 'file') await fs.writeFile(root, 'not a folder');
    if (kind === 'other') {
      await fs.mkdir(path.join(root, 'b'), { recursive: true });
      await fs.writeFile(path.join(root, 'other.md'), 'o');
    }
    rootIs = kind;
  };
  const moveVaultBack = async () => {
    if (rootIs === 'other') await settled(() => fs.rm(root, { recursive: true, force: true }));
    else await settled(() => fs.rm(root, { force: true }));
    await settled(() => fs.rename(away, root));
    rootIs = 'here';
  };
  // A whole tree moved in at once (two sub-folders and a file, made aside) while a file of its
  // parent is removed, fired on the parent; the job that adds it is held on one of its own
  // listings while the vault folder moves away, so the vault folder is found lost in the middle
  // of adding the tree, with the parent's deletion still to make.
  const stage = `${root}-stage`;
  let trees = 0;
  const treeIn = async (): Promise<string> => {
    const parent = pick3(['', 'a', 'b'] as const);
    const target = path.join(root, ...parent.split('/').filter(Boolean), 't');
    if (rootIs !== 'here' || !(await exists(path.dirname(target))) || (await exists(target))) {
      return `tree into ${parent}/t: skipped`;
    }
    const made = path.join(stage, `t${trees++}`);
    await fs.mkdir(path.join(made, 's1'), { recursive: true });
    await fs.mkdir(path.join(made, 's2'));
    await fs.writeFile(path.join(made, 's1', 'n0.md'), 's1');
    await fs.writeFile(path.join(made, 's2', 'n1.md'), 's2');
    await fs.writeFile(path.join(made, 'n2.md'), 't');
    await settled(() => fs.rename(made, target));
    // A file of the parent goes in the same moment, so the parent's listing has a deletion to
    // make after it has added the tree.
    const gone = pick3(FILES);
    await fs.rm(path.join(path.dirname(target), gone), { force: true });
    const heldNow = new Promise<void>((res) => {
      onHeld = res;
    });
    holdAt = calls + 3 + Math.floor(r3() * 6);
    fire(parent, 't', 'rename');
    let what = `tree into ${parent}/t`;
    if (await reached(heldNow, Promise.resolve())) {
      const kind = pick3(
        canLink ? (['away', 'away', 'file', 'link'] as const) : (['away', 'away', 'file'] as const),
      );
      await moveVaultAway(kind);
      selfEvents();
      what += `, held: vault folder -> ${kind}`;
    }
    release();
    return what;
  };
  /** Arms the hold `1..spread` disk calls ahead; resolves when that call is held. */
  const holdSoon = (spread: number): Promise<void> => {
    holdAt = calls + 1 + Math.floor(r2() * spread);
    return new Promise<void>((res) => {
      onHeld = res;
    });
  };
  /** Waits until the held call is reached (true) or the work it was armed for ended (false). */
  const reached = (heldNow: Promise<void>, pending: Promise<unknown>) =>
    Promise.race([
      heldNow.then(async () => {
        const until = Date.now() + 5_000; // bounded; the calls on their way decide nothing here
        while (inFlight > 0 && Date.now() < until) await new Promise((res) => setTimeout(res, 1));
        return true;
      }),
      Promise.all([pending, w.whenIdle()]).then(() => false),
    ]);
  /** While a job is held in the middle: what else happens meanwhile, from the second stream. */
  const interfere = async (): Promise<string> => {
    const done: string[] = [];
    const n = 1 + Math.floor(r2() * 2);
    for (let j = 0; j < n; j++) {
      const what = pick2(
        polling
          ? (['vault', 'rmdir'] as const)
          : (['vault', 'rmdir', 'event', 'break', 'tick'] as const),
      );
      if (what === 'vault') {
        if (rootIs === 'here') {
          const kind = pick2(
            canLink ? (['away', 'link', 'file'] as const) : (['away', 'file'] as const),
          );
          await moveVaultAway(kind);
          done.push(`vault folder -> ${kind}`);
        } else {
          await moveVaultBack();
          done.push('vault folder back');
        }
      } else if (what === 'rmdir') {
        const d = pick2(POOL.slice(0, 5));
        if (rootIs === 'here')
          await fs.rm(path.join(root, ...d.split('/')), { recursive: true, force: true });
        done.push(`rmdir ${d}`);
      } else {
        const open = openWatches();
        const rel = open.length > 0 ? pick2(open) : null;
        if (what === 'event' && rel !== null) fire(rel, null, 'rename');
        if (what === 'break' && rel !== null) breakWatch(rel);
        if (what === 'tick') void tick();
        done.push(what === 'tick' ? 'tick' : `${what} on ${rel}`);
      }
    }
    if (!polling && r4() < 0.25) {
      internals.firePathCheck();
      done.push('vault path check');
    }
    selfEvents();
    return done.join(', ');
  };
  /**
   * `close()` while a job is held (or at once, if none is), then: once the work in flight has run
   * out, nothing more starts, nothing is emitted, no watch is open and no timer is armed.
   */
  const closeNow = async (step: string, pending: Promise<unknown>) => {
    w.close();
    const mark = record.length;
    release();
    await Promise.race([
      pending.catch(() => undefined),
      new Promise((res) => setTimeout(res, 5_000)),
    ]);
    // The work in flight runs out on the disk's time: waited for, bounded (5 s), never decided by.
    const until = Date.now() + 5_000;
    while (internals.active > 0 && Date.now() < until) {
      await new Promise((res) => setTimeout(res, 2));
    }
    const detail = `${where(`${step}, after close()`)}\n${log.join('\n')}`;
    expect(internals.active, detail).toBe(0);
    for (let i = 0; i < 10; i++) await new Promise((res) => setImmediate(res));
    // A call that started before close() may still end after it; nothing may start.
    expect(
      record.slice(mark).filter((e) => e.kind !== 'vault'),
      detail,
    ).toEqual([]);
    expect(openWatches(), detail).toEqual([]);
    expect(osWatches.filter((t) => !t.closed).length, `${detail}\nOS watches open`).toBe(0);
    expect(
      [internals.flushArmed, internals.retryArmed, internals.pollArmed, internals.pathCheckArmed],
      detail,
    ).toEqual([false, false, false, false]);
    expect(belowLostVault(record), detail).toEqual([]);
  };

  // Some scenarios end early: `close()` in the middle of a job at a step of their own.
  const closeAtStep = r2() < 0.25 ? 10 + Math.floor(r2() * (STEPS - 10)) : -1;
  try {
    await w.ready;
    await idle('ready');
    for (let i = 0; i < STEPS; i++) {
      // About one step in three lands a second step in the middle of the job the first starts.
      const midJob = i === closeAtStep || r2() < 0.3;
      let broke: string | null = null;
      const heldNow = midJob ? holdSoon(6) : null;
      let pending: Promise<unknown> = Promise.resolve();
      const x = r();
      const dirs = [''];
      if (rootIs === 'here') {
        for (const d of POOL) if (await exists(path.join(root, ...d.split('/')))) dirs.push(d);
      }
      const folder = pick(dirs);
      const at = (name: string) => path.join(root, ...folder.split('/').filter(Boolean), name);
      const relIn = (name: string) => (folder === '' ? name : `${folder}/${name}`);
      let step: string;
      if (rootIs !== 'here' && x < 0.55) {
        step = `vault folder back from ${rootIs}`;
        await moveVaultBack();
        fire('', pick(FILES), 'rename');
      } else if (rootIs === 'here' && x < 0.16) {
        const name = pick(FILES);
        const had = await exists(at(name));
        await fs.writeFile(at(name), 'c'.repeat(1 + Math.floor(r() * 5)));
        if (had) await edited(relIn(name), true);
        step = `create ${folder}/${name}`;
        fire(folder, name, r() < 0.8 ? 'rename' : 'change');
      } else if (rootIs === 'here' && x < 0.28) {
        const name = pick(FILES);
        // Always to another size: an edit that keeps size and time is a documented limit.
        if (await exists(at(name))) {
          await fs.appendFile(at(name), 'e'.repeat(1 + Math.floor(r() * 3)));
          await edited(relIn(name), true);
        }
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
        const replaces = from !== to && (await exists(at(to)));
        const moved = await exists(at(from));
        if (moved) await fs.rename(at(from), at(to));
        step = `rename ${folder}/${from} -> ${to}`;
        const namesTo = r() < 0.5;
        if (moved && replaces) await edited(relIn(to), namesTo);
        fire(folder, from, 'rename');
        if (namesTo) fire(folder, to, 'rename');
      } else if (rootIs === 'here' && x < 0.5) {
        const d = pick(POOL);
        let written: string | null = null;
        if (await exists(path.join(root, ...parentOf(d).split('/').filter(Boolean)))) {
          await fs.mkdir(path.join(root, ...d.split('/')), { recursive: true });
          if (r() < 0.6) {
            written = pick(FILES);
            const file = path.join(root, ...d.split('/'), written);
            const had = await exists(file);
            await fs.writeFile(file, 'm');
            if (had) await edited(`${d}/${written}`, true);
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
        const open = openWatches();
        const rel = open.length > 0 ? pick(open) : null;
        step = `watch of ${rel} breaks`;
        if (rel !== null) {
          breakWatch(rel);
          broke = rel;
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
        if (!polling && r4() < 0.25) {
          step = 'vault path check';
          internals.firePathCheck();
        } else {
          step = polling ? 'pass' : 'tick';
          pending = tick();
        }
      } else if (rootIs === 'here' && x < 0.93) {
        const kinds = canLink
          ? (['away', 'link', 'file', 'other'] as const)
          : (['away', 'file', 'other'] as const);
        const kind = pick(kinds);
        await moveVaultAway(kind);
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
      if (heldNow) {
        selfEvents(); // the OS's events for this step arrive before the job is held, as usual
        if (await reached(heldNow, pending)) {
          if (i === closeAtStep) {
            log.push(`   (in the middle of its job: close())`);
            await closeNow(`${i} ${step}`, Promise.all([pending, w.whenIdle()]));
            return;
          }
          log.push(`   (in the middle of its job: ${await interfere()})`);
        }
        release();
      }
      await pending;
      selfEvents();
      await idle(`${i} ${step}`);
      // Often, an edit in the folder whose watch just broke, once the break's job has taken its
      // stamps (the step is idle): the case the edit oracle exists for, which only the stamps
      // can report (no watch, so no event).
      if (broke === null && !polling && rootIs === 'here' && r4() < 0.2) {
        const open = openWatches();
        if (open.length > 0) {
          broke = open[Math.floor(r4() * open.length)] as string;
          breakWatch(broke);
          log.push(`-- ${i}+ watch of ${broke} breaks`);
          await idle(`${i}+ watch of ${broke} breaks`);
        }
      }
      if (broke !== null && rootIs === 'here' && r4() < 0.7) {
        const edit = await editUnwatched(broke);
        if (edit) {
          log.push(`-- ${i}+ ${edit}`);
          await idle(`${i}+ ${edit}`);
        }
      }
      broke = null;
      if (r3() < 0.15) {
        const tree = await treeIn();
        log.push(`-- ${i}+ ${tree}`);
        selfEvents();
        await idle(`${i}+ ${tree}`);
      }
    }
    // The end: the vault folder back, every failure switched off, then ticks (passes) until
    // nothing is due and the timer is not armed, bounded.
    rules = [];
    failFor.clear();
    if (rootIs !== 'here') {
      await moveVaultBack();
      // As the step that moves it back: events mode notices a vault folder swapped back only
      // through its watch (a documented limit), so its watch reports something.
      fire('', 'n0.md', 'rename');
      selfEvents();
      await idle('vault folder back at the end');
    }
    for (let k = 0; k < 6; k++) {
      await tick();
      await idle(`end ${k}`);
      if (!polling && !internals.retryArmed && w.stats().failed === 0) break;
      if (polling && k >= 1) break;
    }
    const folders = internals.folders;
    const state = [...folders.values()].map(
      (f) => `${f.rel || '(vault)'}: ${f.watch.kind} ${f.listing} [${[...f.files].join(' ')}]`,
    );
    const detail = `${where('end')}\n${log.join('\n')}\n-- the watcher's folders\n${state.join('\n')}`;
    expect([...present].sort(), detail).toEqual(await visibleFiles(root));
    expect(unreported(record, edits, new Set(await visibleFiles(root))), detail).toEqual([]);
    const stats = w.stats();
    expect(stats.failed, detail).toBe(0);
    if (!polling) {
      expect(internals.retryArmed, detail).toBe(false);
      const open = [...handles.values()].filter((h) => !h.closed).length;
      expect(open, detail).toBe(stats.folders);
      expect(treeViolations(), detail).toEqual([]);
    }
    // The last step: a job started and held at one of its first disk calls, then `close()`.
    const heldNow = holdSoon(5);
    let pending: Promise<unknown> = Promise.resolve();
    const last = polling
      ? 'pass'
      : pick2([
          'vault event',
          'new folder',
          'break',
          'change on known names',
          'sub-folder replaced, change',
          'sub-folder replaced, nameless',
        ] as const);
    // Names the vault folder holds now, sorted (the disk's order is no decision).
    const atVault = ((await realReaddir(root)) as string[])
      .filter((n) => !n.startsWith('.') && n !== '_brainstem')
      .sort();
    const subs = atVault.filter((n) => n === 'a' || n === 'b');
    if (last === 'pass') pending = internals.pass();
    else if (last === 'vault event') fire('', null, 'rename');
    else if (last === 'new folder') {
      await fs.mkdir(path.join(root, 'b', 'e', 'f'), { recursive: true });
      await fs.writeFile(path.join(root, 'b', 'e', 'f', 'n0.md'), 'f');
      fire('b', 'e', 'rename');
      fire('b/e', 'f', 'rename');
    } else if (last === 'break') {
      const open = openWatches();
      const rel = open.length > 0 ? pick2(open) : '';
      breakWatch(rel);
    } else if (last === 'change on known names') {
      // Every name known: the flush takes the `lstat` route, one `lstat` per name.
      for (const name of atVault) fire('', name, 'change');
    } else {
      // Another folder under a known name: the old one moved aside (a dot name, never seen), so
      // the new one cannot get the old one's file number back.
      const sub = subs.length > 0 ? pick2(subs) : null;
      if (sub !== null) {
        await fs.rename(path.join(root, sub), path.join(root, `.old-${sub}`));
        await fs.mkdir(path.join(root, sub));
        await fs.writeFile(path.join(root, sub, 'n0.md'), 'new');
      }
      if (last === 'sub-folder replaced, change') fire('', sub, 'change');
      else fire('', null, 'rename');
    }
    log.push(`-- last: ${last}, then close()`);
    await reached(heldNow, pending);
    await closeNow(`last: ${last}`, Promise.all([pending, w.whenIdle()]));
  } finally {
    release();
    w.close();
    vi.restoreAllMocks();
    // `FOLDER_WATCH_TRACE=<folder>`: each scenario's record and log, one file per seed and mode,
    // to compare two versions of the watcher on the same machine (the disk's listing order and
    // timing are part of what a seed does not fix).
    const traceDir = process.env.FOLDER_WATCH_TRACE;
    if (traceDir) {
      const lines = [...record.map((e) => `${e.kind} ${e.rel} ${e.note ?? ''}`), '--', ...log];
      await fs.writeFile(path.join(traceDir, `${PREFIX[variant]}${seed}.txt`), lines.join('\n'));
    }
    await settled(() => fs.rm(root, { recursive: true, force: true }));
    await settled(() => fs.rm(away, { recursive: true, force: true }));
    await fs.rm(stage, { recursive: true, force: true });
  }
}

describe('FolderWatcher, seeded scenarios against the disk and the invariants', () => {
  const variants: Variant[] = ['events', 'polling', 'shared'];
  for (const variant of variants) {
    const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);
    // Seeds found by a deeper run that reach a case the first dozen do not, kept by default.
    for (const extra of EXTRA_SEEDS) if (!seeds.includes(extra)) seeds.push(extra);
    for (const seed of seeds) {
      const name =
        variant === 'shared' ? 'events mode over one shared OS watch' : `${variant} mode`;
      it(`${name}, seed ${seed}`, async () => {
        await scenario(seed, variant);
      });
    }
  }
});
