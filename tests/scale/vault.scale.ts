import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLIENT_SAFE_RESULT_CHARS } from '../../src/storage/limits.ts';
import { defaultPoolSize } from '../../src/vault/index-pool.ts';
import { type Harness, startHarness } from '../tools/harness.ts';

/**
 * The scale run. Every problem of scale this server has had (an index that held the text of the
 * whole vault, list results a client refused, a watcher that lost events) was found on one real
 * vault of about 37,000 long notes, after the code had shipped with green tests over a handful
 * of notes. This run gives CI a vault of that shape: 40,000 notes of ~3.5 KB in 200 folders,
 * a dozen frontmatter fields, 3,000 tags, six links each and one hub that every note links to.
 *
 * It asserts what this seed measures. Memory bounds sit about 1.4x above it (the graph's 1.25x).
 * A time bound is at least three times the slowest of six runs of this code on one development
 * machine (2026-12-15). CI's Linux runner measured the scale run of 0.10.0 1.05x to 1.8x slower
 * than this machine measured the same commit (the stat-heavy figures at the top of that range:
 * build 23.8 s against 19.6–21.0, idle reconcile 1,043 ms against 925–996, vault_list 1,327 ms
 * against 759–780, the first polling pass 457 ms against 252–272; regex literal 4.5 s against
 * 4.2–4.3), so three times leaves room over that. The runner may also have fewer cores, so fewer
 * index workers:
 *   index    ~2.0 KB serialized per note                          → under 2.8 KB
 *   memory   ~3.4 KB of heap per note, ~4.8 KB with the graph     → under 4.8 KB and 5.95 KB
 *   the graph alone ~1.45 KB per note                             → under 1.82 KB
 *   heap / serialized ~1.7                                        → under 2.5
 *   build    3.6–4.1 s on four worker threads, 10.7–12.2 s on one → under 30 s and 60 s
 *   idle reconcile pass 0.25–0.29 s, re-reads nothing             → under 2 s, 0 changes
 *   one vault walk 0.23–0.27 s                                    → under 1.5 s
 *   every list-shaped tool result fits the strictest client (CLIENT_SAFE_RESULT_CHARS), each call
 *   under 8 s (the slowest, vault_search's ranked default without ripgrep: 1.2–1.4 s), and the
 *   first vault_analytics_summary under 1.5 s (0.35–0.39 s)
 * A second review showed the first version of this run passing with the retention bug put back:
 * its names were under 13 characters (V8 copies those) and its scalars quoted (already copies).
 * The numbers are logged on every run, so drift shows long before a bound trips.
 */
const NOTES = 40_000;
const FOLDERS = 200;
const TAGS = 3_000;
const BODY_CHARS = 3_000;

/** Warm-boot ceiling for the machine-local index cache (src/storage/local-cache.ts): a client
 *  that starts the stdio server per session must be ready in a few seconds even on this vault.
 *  Six runs on the development machine (2026-12-15): a warm deferred boot 1.28–1.50 s, a warm
 *  blocking boot (the HTTP server's restart) to a ready index 0.92–1.30 s; a cold one 4.3–4.8 s
 *  on four worker threads and 11.4–13.1 s on one (each including a 0.36–0.39 s cache save). The
 *  ceiling is four times the slowest warm boot. */
const WARM_BOOT_MAX_MS = 6_000;
/** Warm must be meaningfully faster than cold, not merely "not slower": against a cold boot on one
 *  thread, which does all the work the cache saves, the warm boot measured 8.4x to 9.0x faster
 *  (seven runs), so the bound is a third of the smallest ratio: 2.8 (it was 3, which kept only
 *  2.8x to 2.9x of room). */
const WARM_VS_COLD_DIVISOR = 2.8;
/** The HTTP server's start from the cache: the blocking boot until the link graph it builds right
 *  after the index is ready is done, which is when main.ts can listen. 1,695–1,739 ms in three
 *  runs (2026-12-15; 1,790 and 1,855 ms in one more run of this test alone), against 0.92–0.99 s
 *  to a ready index in the same runs: the graph's build is about 0.75 s of it. The ceiling is
 *  over three times the slowest. */
const BLOCKING_LISTEN_MAX_MS = 6_000;
/** Against a cold boot on worker threads, itself about three times faster, the warm deferred
 *  boot measured 3.2x to 3.4x faster and the warm blocking boot 4.1x to 4.7x: warm must be at
 *  least 5% faster than that, a third of the smallest measured ratio (3.19x). */
const WARM_VS_POOLED_COLD_DIVISOR = 1.05;
/** The warm boot loads entries from the cache instead of reading and parsing every note, so its
 *  heap should be no worse than the cold boot's; 10% covers run-to-run GC/measurement noise. */
const WARM_HEAP_OVER_COLD_TOLERANCE = 0.1;
/** The pooled build's heap against the in-thread one's: 2.3% above it for the index (3,382 against
 *  3,305–3,306 B/note) and 1.6% with the graph (4,832 against 4,754–4,755), the same in three
 *  runs, once the fill shares strings as an in-thread entry does (13% above before). 5% leaves
 *  room without letting that come back. */
const POOLED_HEAP_OVER_IN_THREAD = 1.05;
/** The build on worker threads (3.6–4.1 s, six runs) and on the main thread alone (10.7–12.2 s).
 *  CI's runner measured 0.10.0's build 1.13x to 1.21x slower than this machine; with fewer cores
 *  it starts fewer workers (one on a two-core runner, where the build is about the in-thread one's,
 *  about 15 s there). */
const POOLED_BUILD_MAX_MS = 30_000;
const IN_THREAD_BUILD_MAX_MS = 60_000;
/** One idle reconcile pass, 245–292 ms, and the walk it starts with, 225–270 ms (six runs;
 *  0.10.0's pass, with one stat at a time, took 925–996 ms on the same machine). */
const RECONCILE_PASS_MAX_MS = 2_000;
const WALK_MAX_MS = 1_500;
/** Each list-shaped call: the slowest is vault_search's ranked default on the builtin engine
 *  (it counts every note first), 1,190–1,368 ms in six runs; the next, vault_list at depth 3,
 *  426–486 ms. */
const LIST_CALL_MAX_MS = 8_000;
/** The first analytics call of a session: 346–387 ms in six runs (it lists the vault and reads
 *  nothing). 0.10.0 read every note for it: 1,754–1,840 ms on the same machine, which this bound
 *  fails. */
const ANALYTICS_FIRST_CALL_MAX_MS = 1_500;

// 18 characters: V8 copies a substring under 13, and a copy cannot show a retention bug
const name = (i: number): string => `working-note-${String(i).padStart(5, '0')}`;
const folder = (i: number): string => `area-${String(i % FOLDERS).padStart(3, '0')}`;
const notePath = (i: number): string => `${folder(i)}/${name(i)}.md`;

/** Deterministic PRNG (mulberry32): the same vault on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function noteText(i: number, rand: () => number): string {
  const pick = (n: number): number => Math.floor(rand() * n);
  const links = Array.from({ length: 5 }, () => `[[${name(pick(NOTES))}]]`);
  const tags = Array.from({ length: 3 }, () => `topic-${pick(TAGS)}`);
  const status = ['open', 'waiting', 'done', 'archived'][pick(4)];
  const day = `2026-${String(1 + pick(12)).padStart(2, '0')}-${String(1 + pick(28)).padStart(2, '0')}`;
  const frontmatter = [
    '---',
    // unquoted on purpose: a plain scalar is a slice of the note, a quoted one is already a copy
    `title: ${name(i)} with a title of ordinary length for a working note`,
    `status: ${status}`,
    `date: ${day}`,
    `owner: person-${pick(40)}`,
    `priority: ${1 + pick(5)}`,
    `summary: what this note is about in one sentence of the usual length and number ${i}`,
    `related:\n  - "[[${name(pick(NOTES))}]]"\n  - "[[${name(pick(NOTES))}]]"`,
    `tags:\n${tags.map((t) => `  - ${t}`).join('\n')}`,
    `estimate: ${pick(100)}`,
    `reviewed: ${pick(2) === 0}`,
    '---',
  ].join('\n');
  const paragraph = `Paragraph of note ${i} with ordinary words in it, neither short nor long. `;
  const sections = ['Context', 'Notes', 'Decisions', 'Next'].map(
    (h, k) =>
      `## ${h} of ${name(i)}\n\n${paragraph.repeat(Math.ceil(BODY_CHARS / 4 / paragraph.length))}\n` +
      `See ${links[k]} and [[hub]].\n`,
  );
  return `${frontmatter}\n\n# ${name(i)}\n\n${sections.join('\n')}\nAlso ${links[4]}. #inline-${pick(50)}\n`;
}

async function seed(root: string): Promise<void> {
  const rand = mulberry32(0x5ca1e);
  for (let f = 0; f < FOLDERS; f += 1)
    await fs.mkdir(path.join(root, folder(f)), { recursive: true });
  await fs.writeFile(path.join(root, 'hub.md'), '# hub\n\nEvery note links here.\n');
  const CHUNK = 500;
  for (let start = 0; start < NOTES; start += CHUNK) {
    const writes: Promise<void>[] = [];
    for (let i = start; i < Math.min(start + CHUNK, NOTES); i += 1) {
      writes.push(fs.writeFile(path.join(root, notePath(i)), noteText(i, rand)));
    }
    await Promise.all(writes);
  }
}

/** An `import` specifier (a quoted file URL) for a repo file: a bare absolute path is not valid on Windows. */
const fileUrl = (file: string) => JSON.stringify(pathToFileURL(path.resolve(file)).href);

/** Runs in a child with an exposed GC: heap can only be measured honestly there. */
const MEASURE = `
import { performance } from 'node:perf_hooks';
import { createLocalRuntime } from ${fileUrl('src/vault/runtime.ts')};
const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed; };
const before = heap();
const t0 = performance.now();
// The default: a vault this size parses on worker threads (src/vault/index-pool.ts).
const runtime = await createLocalRuntime({ vaultPath: process.argv[1], ripgrepPath: null, reconcileMs: 0, warmGraph: false });
const buildMs = performance.now() - t0;
const buildRssKB = process.resourceUsage().maxRSS;
const afterIndex = heap();
runtime.graph.backlinks('hub.md');
const afterGraph = heap();
// The runtime runs one pass of its own once the watcher's first scan is done; let it finish, so
// the idle pass timed below runs alone (reconciledAt is set when a pass ends).
for (let i = 0; i < 2400 && runtime.index.reconciledAt === null; i += 1) {
  await new Promise((r) => setTimeout(r, 25));
}
const pass = await runtime.index.reconcile(runtime.adapter);
// One walk of the whole vault: the listing a reconcile pass, the cache's validation and analytics
// each start with (a folder's files are statted LIST_STAT_CONCURRENCY at a time).
const twalk = performance.now();
const walked = await runtime.adapter.list('', { depth: Number.POSITIVE_INFINITY, includeDirs: false });
const walk = { ms: performance.now() - twalk, files: walked.length };
const reconciledAt = runtime.index.reconciledAt?.getTime();
const { FolderWatcher } = await import(${fileUrl('src/storage/folder-watch.ts')});
const tw = performance.now();
const watcher = new FolderWatcher({ root: process.argv[1], onChange: () => {} });
let watch;
try {
  await watcher.ready;
  watch = { readyMs: performance.now() - tw, folders: watcher.stats().folders };
} finally {
  watcher.close();
}
const out = {
  watch, notes: runtime.index.size(), buildMs, indexBytes: runtime.index.byteSize(),
  indexHeap: afterIndex - before, withGraphHeap: afterGraph - before, pass, walk,
  buildRssKB, workers: runtime.indexWorkerStats() ?? null,
};
// The graph measurements come last and run in one synchronous stretch (no await between an
// upsert, its query and the stats read): a background reconcile pass (the runtime answers a
// watcher error with one) cannot remove the synthetic note in between, and nothing above
// describes a vault that holds it. A pass during the watcher's startup is reported, not hidden.
// The plan vault_move makes before taking its lock, for a move of hub.md (every note links to
// it); the plan it makes under the lock is timed below, after one write.
const { planMove, replanInLock } = await import(${fileUrl('src/tools/move.ts')});
const warnings = [];
const tc = { runtime, log: () => {}, warn: (m) => warnings.push(m), readOnly: false };
const tf0 = performance.now();
const firstPlan = await planMove(tc, 'hub.md', 'moved/hub.md', [], undefined);
const hubFirstMs = performance.now() - tf0;
const passDuringWatch = runtime.index.reconciledAt?.getTime() !== reconciledAt;
const sample = runtime.index.all()[1234];
const t1 = performance.now();
runtime.index.upsert({ ...sample, links: [...sample.links], hash: 'changed' });
runtime.graph.resolve('hub', sample.path);
const resolveAfterWriteMs = performance.now() - t1;
const t2 = performance.now();
runtime.index.upsert({ ...sample, path: 'zz-new-note.md', links: [...sample.links] });
runtime.graph.backlinks('hub.md');
const backlinksAfterAddMs = performance.now() - t2;
// A full rebuild, as the first build and an overflow past MAX_INCREMENTAL_CHANGES pay it.
const t3 = performance.now();
runtime.graph.refresh();
runtime.graph.backlinks('hub.md');
const fullRebuildMs = performance.now() - t3;
const graphStats = runtime.graph.stats();
// The graph's part of a move after one write: the plan vault_move makes under its lock, which
// reads hub.md's backlinks from the incremental graph (no full rebuild) and checks every link
// against its note's current index entry.
runtime.index.upsert({ ...sample, links: [...sample.links], hash: 'before-move' });
const t4 = performance.now();
const movePlan = replanInLock(tc, firstPlan, []);
const planAfterWriteMs = performance.now() - t4;
const planSources = movePlan.rewritesBySource.size;
// An ordinary single-note move (a few backlinks), for what the scan under the lock costs there.
const tn0 = performance.now();
const oneFirst = await planMove(tc, 'area-007/working-note-00007.md', 'moved/one.md', [], undefined);
const noteFirstMs = performance.now() - tn0;
const t6 = performance.now();
replanInLock(tc, oneFirst, []);
const notePlanMs = performance.now() - t6;
// A folder move: one of the 200 folders (200 notes), planned before and under the lock.
const inFolder = runtime.index.all().filter((e) => e.path.startsWith('area-007/'));
const underFolder = inFolder.map((e) => ({ path: e.path, kind: 'note' }));
const tfo0 = performance.now();
const folderFirst = await planMove(tc, 'area-007', 'moved-area', underFolder, undefined);
const folderFirstMs = performance.now() - tfo0;
const t5 = performance.now();
const folderPlan = replanInLock(tc, folderFirst, underFolder);
const folderPlanMs = performance.now() - t5;
const folderSources = folderPlan.rewritesBySource.size;
// The scan found nothing the graph had not listed: no warning, and no rebuild after the one
// timed above.
const statsAfterPlans = runtime.graph.stats();
// Every entry replaced (an external tool or a sync client rewriting the vault) with no graph
// query in between: what the graph keeps of the replaced entries until its next query.
const beforeChurn = heap();
for (const e of runtime.index.all()) runtime.index.upsert({ ...structuredClone(e), hash: 'churn' });
const churnGrowth = heap() - beforeChurn;
Object.assign(out, {
  resolveAfterWriteMs, backlinksAfterAddMs, fullRebuildMs, graphStats, passDuringWatch,
  churnGrowth, planAfterWriteMs, planSources, folderPlanMs, folderSources, notePlanMs,
  hubFirstMs, noteFirstMs, folderFirstMs, statsAfterPlans, warnings,
});
// Polling mode, through the adapter as the server uses it, after the figures above (the change
// it makes reaches the index): from the subscription to the end of the first pass (one listing
// per folder and one lstat per file, what every later pass does), then one change made after
// ready and the time until its event, with the shortest period: at most one period plus one
// steady pass.
const { LocalFSAdapter } = await import(${fileUrl('src/storage/local-fs.ts')});
const { promises: fsp } = await import('node:fs');
const pollMs = 250;
const polling = await LocalFSAdapter.create(process.argv[1], { ripgrepPath: null, watchPollMs: pollMs });
let seen = null;
const tp = performance.now();
const stop = polling.watch((e) => { if (e.path === seen) seen = true; });
let poll;
try {
  await polling.watchReady();
  const readyMs = performance.now() - tp;
  const mode = polling.watchStats().mode;
  const target = runtime.index.all()[777].path;
  seen = target;
  const tc = performance.now();
  await fsp.appendFile(process.argv[1] + '/' + target, 'polling pass\\n');
  for (let i = 0; i < 1200 && seen !== true; i += 1) await new Promise((r) => setTimeout(r, 25));
  poll = { readyMs, mode, pollMs, changeMs: seen === true ? performance.now() - tc : -1 };
} finally {
  stop();
}
out.poll = poll;
await runtime.close();
console.log(JSON.stringify(out));
`;

/** The same build on the main thread only (`indexWorkers: false`): the index must be the same
 *  size, and the heap bounds hold for both. */
const MEASURE_IN_THREAD = `
import { performance } from 'node:perf_hooks';
import { createLocalRuntime } from ${fileUrl('src/vault/runtime.ts')};
const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed; };
const before = heap();
const t0 = performance.now();
const runtime = await createLocalRuntime({
  vaultPath: process.argv[1], ripgrepPath: null, reconcileMs: 0, indexWorkers: false, warmGraph: false,
});
const buildMs = performance.now() - t0;
const buildRssKB = process.resourceUsage().maxRSS;
const afterIndex = heap();
runtime.graph.backlinks('hub.md');
const afterGraph = heap();
const out = {
  notes: runtime.index.size(), buildMs, buildRssKB, indexBytes: runtime.index.byteSize(),
  indexHeap: afterIndex - before, withGraphHeap: afterGraph - before,
  workers: runtime.indexWorkerStats() ?? null,
};
await runtime.close();
console.log(JSON.stringify(out));
`;

/** Cold vs warm deferred boot (the stdio server), then a warm blocking boot (the HTTP server's
 *  restart), through the machine-local index cache both entry points use
 *  (src/storage/local-cache.ts) — its own temp cache home, never the developer's real one. */
const MEASURE_CACHE = `
import { performance } from 'node:perf_hooks';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalRuntime } from ${fileUrl('src/vault/runtime.ts')};
import { createIndexCacheHandle, resolveLocalCacheDir } from ${fileUrl('src/storage/local-cache.ts')};
import { evaluateQuery } from ${fileUrl('src/vault/query.ts')};

const heap = () => { global.gc(); global.gc(); return process.memoryUsage().heapUsed; };
const root = process.argv[1];
// 'in-thread' measures every boot below with the workers off; otherwise the default.
const indexWorkers = process.argv[2] === 'in-thread' ? false : undefined;
const cacheHome = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-scale-cache-'));
const vaultRealPath = await fs.realpath(root);
const resolved = await resolveLocalCacheDir(vaultRealPath, {
  env: { BRAINSTEM_CACHE_HOME: cacheHome },
  platform: process.platform,
  homedir: () => os.homedir(),
  fs: { mkdir: (p, opts) => fs.mkdir(p, opts), realpath: (p) => fs.realpath(p) },
});
if (!resolved.ok) throw new Error('could not resolve a scratch cache dir: ' + resolved.error);

const QUERIES = [
  { where: [{ field: 'status', op: 'eq', value: 'open' }] },
  { groupBy: 'owner', countOnly: true },
  { where: [{ field: 'priority', op: 'gte', value: 4 }] },
];

let savedInfo = null;
const before1 = heap();
const t0 = performance.now();
const cold = await createLocalRuntime({
  vaultPath: root, ripgrepPath: null, reconcileMs: 0, deferIndex: true, indexWorkers, warmGraph: false,
  indexCache: createIndexCacheHandle(resolved.dir, resolved.key, 'scale-test'),
  onIndexCacheSaved: (info) => { savedInfo = info; },
});
await cold.indexReady;
const coldMs = performance.now() - t0;
const coldRssKB = process.resourceUsage().maxRSS;
const coldWorkers = cold.indexWorkerStats() ?? null;
const coldHeap = heap() - before1;
const coldTotals = QUERIES.map((q) => evaluateQuery(cold.index.all(), cold.graph, q).total);
await cold.close();

const cacheFileName = (await fs.readdir(resolved.dir)).find((f) => f.startsWith('index-v'));
const cacheFileBytes = (await fs.stat(path.join(resolved.dir, cacheFileName))).size;

const before2 = heap();
const t1 = performance.now();
const warm = await createLocalRuntime({
  vaultPath: root, ripgrepPath: null, reconcileMs: 0, deferIndex: true, indexWorkers, warmGraph: false,
  indexCache: createIndexCacheHandle(resolved.dir, resolved.key, 'scale-test'),
});
await warm.indexReady;
const warmMs = performance.now() - t1;
const warmHeap = heap() - before2;
const warmTotals = QUERIES.map((q) => evaluateQuery(warm.index.all(), warm.graph, q).total);
const warmCacheStats = warm.indexCacheStats();
await warm.close();

// The HTTP server's restart: the blocking boot, from the same cache. blockingWarmMs runs until
// createLocalRuntime returns, when the index is ready. The runtime then builds the link graph
// once, synchronously, in a setImmediate it scheduled before returning; main.ts awaits I/O
// (the token store) after the runtime returns and starts listening only later, so that build
// comes first. blockingListenMs runs until it is done: one setImmediate queued now resolves
// after the warm's, which was queued first.
const t2 = performance.now();
const blocking = await createLocalRuntime({
  vaultPath: root, ripgrepPath: null, reconcileMs: 0, indexWorkers,
  indexCache: createIndexCacheHandle(resolved.dir, resolved.key, 'scale-test'),
});
const blockingWarmMs = performance.now() - t2;
await new Promise((r) => setImmediate(r));
const blockingListenMs = performance.now() - t2;
const rebuildsAfterBoot = blocking.graph.stats().rebuilds;
const blockingTotals = QUERIES.map((q) => evaluateQuery(blocking.index.all(), blocking.graph, q).total);
const blockingCacheStats = blocking.indexCacheStats();
const tg = performance.now();
blocking.graph.backlinks('hub.md');
const firstCallMs = performance.now() - tg;
const blockingGraph = { rebuildsAfterBoot, rebuildsAfterCall: blocking.graph.stats().rebuilds, firstCallMs };
await blocking.close();

await fs.rm(cacheHome, { recursive: true, force: true }).catch(() => {});

console.log(JSON.stringify({
  coldMs, warmMs, coldHeap, warmHeap, cacheFileBytes, coldRssKB, coldWorkers,
  saveDurationMs: savedInfo ? savedInfo.durationMs : null,
  coldTotals, warmTotals, warmCacheStats, blockingWarmMs, blockingListenMs, blockingTotals, blockingCacheStats,
  blockingGraph,
}));
`;

let root: string;
let h: Harness | undefined;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-scale-'));
  const t0 = performance.now();
  await seed(root);
  console.log(`[scale] seeded ${NOTES} notes in ${Math.round(performance.now() - t0)} ms`);
});

afterAll(async () => {
  if (h) await h.close();
  else await fs.rm(root, { recursive: true, force: true });
});

describe(`a vault of ${NOTES} notes`, () => {
  it('builds in bounded time and memory, and an idle reconcile pass re-reads nothing', async () => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--expose-gc', '--input-type=module', '-e', MEASURE, root],
      { maxBuffer: 1 << 20 },
    );
    const m = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
      notes: number;
      buildMs: number;
      indexBytes: number;
      indexHeap: number;
      withGraphHeap: number;
      watch: { readyMs: number; folders: number };
      poll: { readyMs: number; mode: string; pollMs: number; changeMs: number };
      resolveAfterWriteMs: number;
      backlinksAfterAddMs: number;
      fullRebuildMs: number;
      churnGrowth: number;
      planAfterWriteMs: number;
      planSources: number;
      folderPlanMs: number;
      notePlanMs: number;
      hubFirstMs: number;
      noteFirstMs: number;
      folderFirstMs: number;
      statsAfterPlans: { rebuilds: number; updates: number };
      warnings: string[];
      folderSources: number;
      graphStats: { rebuilds: number; updates: number };
      passDuringWatch: boolean;
      pass: { refreshed: number; removed: number; added: number; durationMs: number };
      walk: { ms: number; files: number };
      buildRssKB: number;
      workers: { used: number; fellBack: boolean } | null;
    };
    const perNote = (n: number): number => Math.round(n / m.notes);
    // The same build with the workers off, in a child of its own (a heap measured beside the
    // pooled runtime would count both).
    const t = JSON.parse(
      (
        await promisify(execFile)(
          process.execPath,
          ['--expose-gc', '--input-type=module', '-e', MEASURE_IN_THREAD, root],
          { maxBuffer: 1 << 20 },
        )
      ).stdout
        .trim()
        .split('\n')
        .at(-1) ?? '{}',
    ) as {
      notes: number;
      buildMs: number;
      buildRssKB: number;
      indexBytes: number;
      indexHeap: number;
      withGraphHeap: number;
      workers: { used: number; fellBack: boolean } | null;
    };
    console.log(
      `[scale] build on ${m.workers ? `${m.workers.used} worker threads${m.workers.fellBack ? ' (fell back)' : ''}` : 'the main thread (no pool)'}: ` +
        `${Math.round(m.buildMs)} ms, peak RSS ${Math.round(m.buildRssKB / 1024)} MiB · ` +
        `in-thread: ${Math.round(t.buildMs)} ms, peak RSS ${Math.round(t.buildRssKB / 1024)} MiB, ` +
        `${perNote(t.indexHeap)} B/note heap, ${perNote(t.withGraphHeap)} B/note with the graph`,
    );
    // A vault this size starts the default pool whenever the machine has a core to spare.
    const expectedWorkers = defaultPoolSize();
    expect(m.workers).toEqual(
      expectedWorkers >= 1 ? { used: expectedWorkers, fellBack: false } : null,
    );
    expect(t.workers).toBeNull();
    expect(t.notes).toBe(m.notes);
    expect(t.indexBytes).toBe(m.indexBytes);
    console.log(
      `[scale] build ${Math.round(m.buildMs)} ms · index ${perNote(m.indexBytes)} B/note serialized, ` +
        `${perNote(m.indexHeap)} B/note heap, ${perNote(m.withGraphHeap)} B/note with the graph · ` +
        `idle reconcile ${Math.round(m.pass.durationMs)} ms · ` +
        `one vault walk ${Math.round(m.walk.ms)} ms over ${m.walk.files} files · ` +
        `watcher ready in ${Math.round(m.watch.readyMs)} ms over ${m.watch.folders} folders · ` +
        `polling (${m.poll.pollMs} ms period): first pass ${Math.round(m.poll.readyMs)} ms, a change seen after at most ${Math.round(m.poll.changeMs)} ms · ` +
        `graph: resolve after a write ${Math.round(m.resolveAfterWriteMs)} ms, ` +
        `backlinks after an added note ${Math.round(m.backlinksAfterAddMs)} ms, ` +
        `full rebuild ${Math.round(m.fullRebuildMs)} ms, ` +
        `planning a move of hub.md before the lock ${Math.round(m.hubFirstMs)} ms, under it after a write ${Math.round(m.planAfterWriteMs)} ms, ` +
        `of one ordinary note ${Math.round(m.noteFirstMs)} / ${Math.round(m.notePlanMs)} ms, of a 200-note folder ${Math.round(m.folderFirstMs)} / ${Math.round(m.folderPlanMs)} ms, ` +
        `${perNote(m.churnGrowth)} B/note more after every entry was replaced unqueried · ` +
        `reconcile pass during the watcher start: ${m.passDuringWatch}`,
    );
    // After the first build a write is an update, never a rebuild; the second rebuild is the
    // explicit refresh() timed above.
    expect(m.graphStats).toEqual({ rebuilds: 2, updates: 2 });
    expect(m.resolveAfterWriteMs).toBeLessThan(50);
    expect(m.backlinksAfterAddMs).toBeLessThan(200);
    // One full rebuild (what vault_move pays when its scan finds a link the graph missed) plus
    // the query after it: 734 to 856 ms in six runs on the development machine (2026-12-15). CI's
    // runner measured 0.10.0's rebuild at 851 ms against 766–979 ms here (and the whole run 1.05x
    // to 1.8x slower), so about 1.5 s at most is expected there. The bound is meant to catch a
    // rebuild that stopped being linear, not noise.
    expect(m.fullRebuildMs).toBeLessThan(4_000);
    // Every note links to hub.md, and every one is in the plan (zz-new-note.md, added after the
    // first plan chose the lock set, is refused, not planned).
    expect(m.planSources).toBe(NOTES);
    // The plans of a move, from the incremental graph plus one scan of the index for backlinks
    // the graph did not list (the scan alone is 35 to 60 ms; ADR 0010). Six runs on the
    // development machine (2026-12-15), before the lock / under it after one write: hub.md
    // (40,000 linking notes, four links each; its backlinks are listed twice per plan) 210 to
    // 255 / 227 to 261 ms, an ordinary note 71 to 81 / 32 to 37 ms, a 200-note folder 81 to 93 /
    // 42 to 48 ms. Planning a move got slower in this release: the compact link tables (ADR 0010's
    // amendment) list a note's backlinks afresh on every call instead of keeping them. 0.10.0's
    // three runs on the same machine: 195 to 226 / 223 to 237, 69 to 71 / 33 to 35, 72 to 75 /
    // 41 to 42 ms (and backlinks after an added note, above, 16 to 18 ms against 33 to 43 now).
    // So five bounds moved up to three times the slowest run: hub.md before the lock 600 → 770
    // (255 ms), an ordinary note 220 → 245 (81) and 110 → 115 (37), a folder 230 → 280 (93) and
    // 140 → 145 (48). CI's runner measured 0.10.0's plans at 246 / 262, 84 / 40, 82 / 52 ms. The
    // bounds catch a plan that started paying a rebuild again (about 0.8 s). A move of hub.md
    // then rewrites 40,000 notes under the same lock, so the plan is not what it waits for.
    expect(m.hubFirstMs).toBeLessThan(770);
    expect(m.planAfterWriteMs).toBeLessThan(800);
    expect(m.noteFirstMs).toBeLessThan(245);
    expect(m.notePlanMs).toBeLessThan(115);
    expect(m.folderFirstMs).toBeLessThan(280);
    expect(m.folderPlanMs).toBeLessThan(145);
    // The folder's plan has sources (other notes link into it), so its scan had links to skip.
    expect(m.folderSources).toBeGreaterThan(0);
    // The scan stayed silent at 40,000 notes (it found nothing the graph had not listed) and no
    // plan paid a rebuild: the only rebuilds are the first build and the explicit refresh().
    expect(m.warnings).toEqual([]);
    expect(m.statsAfterPlans.rebuilds).toBe(2);
    // Every entry replaced with no query in between: more paths than MAX_INCREMENTAL_CHANGES,
    // so the graph releases its tables (and the old entries they held) until its next query.
    // Measured here, B/note, three runs each: -2,937 with the release alone; -2,809 once the
    // base-name lists were sized to fit; -3,239 once the move-plan timing above ran before it;
    // -1,508 since the link tables keep resolutions and sources (there is less to release).
    // Without the release (and before the lists were sized) one run measured +3,620. So the
    // bound is "no growth".
    expect(perNote(m.churnGrowth)).toBeLessThan(0);
    // the generator's folders plus the vault root
    expect(m.watch.folders).toBe(FOLDERS + 1);
    // The folder watcher is ready in 69 to 73 ms over 201 folders (three runs).
    expect(m.watch.readyMs).toBeLessThan(2_000);
    // One polling pass at 40,000 notes on a local disk takes 233 to 256 ms here, and a change is
    // seen within 277 to 279 ms (the 250 ms period is inside that), three runs. The bounds are
    // over five times that, so a slow runner passes and a pass that stopped being linear (a
    // rescan per file would cost many seconds at this size) does not.
    expect(m.poll.mode).toBe('polling');
    expect(m.poll.readyMs).toBeLessThan(1_500);
    expect(m.poll.changeMs).toBeGreaterThan(0); // the change was seen
    expect(m.poll.changeMs).toBeLessThan(1_500);
    expect(m.notes).toBe(NOTES + 1);
    expect(m.buildMs).toBeLessThan(POOLED_BUILD_MAX_MS);
    expect(t.buildMs).toBeLessThan(IN_THREAD_BUILD_MAX_MS);
    // Bounds sit about 1.4x above what this seed measures (2.0 KB serialized, 3.4 KB of heap),
    // except the graph's, 1.25x: 4,754 to 4,832 B/note with the incremental graph and 1,449 to
    // 1,450 B/note for the graph alone, in three runs each (6,731 and 3,427 in 0.10.0, before the
    // link tables kept resolutions and sources instead of a record per link, ADR 0010's
    // amendment).
    // With the copy in FrontmatterIndex.fromNote disabled the same seed measured 11.4 KB and
    // 13.9 KB, so the retention bug fails all three heap assertions.
    // The same bounds hold for the in-thread build (t) and the pooled one (m), and the pooled
    // index holds no more than the in-thread one: a structured clone copies every string, so
    // before the fill shared what an in-thread entry shares (the link kind literal, a tag that is
    // the frontmatter's own string) the pooled index measured 3,741 B/note of heap and 5,190 with
    // the graph, against 3,306 and 4,755 in this thread; now 3,382 and 4,832 (three runs).
    for (const run of [t, m]) {
      expect(perNote(run.indexBytes)).toBeLessThan(2_800);
      expect(perNote(run.indexHeap)).toBeLessThan(4_800);
      expect(perNote(run.withGraphHeap)).toBeLessThan(5_950);
      expect(perNote(run.withGraphHeap - run.indexHeap)).toBeLessThan(1_820);
      expect(run.indexHeap / run.indexBytes).toBeLessThan(2.5);
    }
    expect(m.indexHeap).toBeLessThan(t.indexHeap * POOLED_HEAP_OVER_IN_THREAD);
    expect(m.withGraphHeap).toBeLessThan(t.withGraphHeap * POOLED_HEAP_OVER_IN_THREAD);
    expect(m.pass).toMatchObject({ refreshed: 0, removed: 0, added: 0 });
    expect(m.pass.durationMs).toBeLessThan(RECONCILE_PASS_MAX_MS);
    // One walk of the whole vault (what a reconcile pass, the cache's validation and analytics
    // each start with) lists every note and stays within its bound.
    expect(m.walk.files).toBe(NOTES + 1);
    expect(m.walk.ms).toBeLessThan(WALK_MAX_MS);
  });

  it.each(['pooled', 'in-thread'])(
    'a warm (cached) deferred boot is fast and small next to a cold one, with identical query results (%s)',
    async (mode) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ['--expose-gc', '--input-type=module', '-e', MEASURE_CACHE, root, mode],
        { maxBuffer: 1 << 20 },
      );
      const m = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
        coldMs: number;
        warmMs: number;
        coldHeap: number;
        warmHeap: number;
        cacheFileBytes: number;
        saveDurationMs: number | null;
        coldTotals: number[];
        warmTotals: number[];
        warmCacheStats: { used: boolean; entriesFromCache: number; entriesRead: number };
        blockingWarmMs: number;
        blockingListenMs: number;
        blockingTotals: number[];
        blockingCacheStats: { used: boolean; entriesFromCache: number; entriesRead: number };
        coldRssKB: number;
        coldWorkers: { used: number; fellBack: boolean } | null;
        blockingGraph: {
          rebuildsAfterBoot: number;
          rebuildsAfterCall: number;
          firstCallMs: number;
        };
      };
      console.log(
        `[scale] index cache (${mode}, workers ${JSON.stringify(m.coldWorkers)}, cold peak RSS ${Math.round(m.coldRssKB / 1024)} MiB): cold ${Math.round(m.coldMs)} ms (incl. a ${Math.round(m.saveDurationMs ?? -1)} ms save) → ` +
          `warm ${Math.round(m.warmMs)} ms (${(m.coldMs / m.warmMs).toFixed(1)}x) · ` +
          `heap cold ${Math.round(m.coldHeap / 1024)} KiB, warm ${Math.round(m.warmHeap / 1024)} KiB · ` +
          `cache file ${Math.round(m.cacheFileBytes / 1024)} KiB · ` +
          `warm blocking boot (the HTTP server's restart) ${Math.round(m.blockingWarmMs)} ms to the index, ` +
          `${Math.round(m.blockingListenMs)} ms with the link graph built (when the HTTP server would listen), ` +
          `then the first backlinks('hub.md') after its graph warm ${m.blockingGraph.firstCallMs.toFixed(1)} ms`,
      );
      expect(m.warmCacheStats).toEqual({
        used: true,
        entriesFromCache: NOTES + 1,
        entriesRead: 0,
        skipped: 0,
      });
      expect(m.coldWorkers === null).toBe(mode === 'in-thread' || defaultPoolSize() < 1);
      expect(m.warmTotals).toEqual(m.coldTotals);
      expect(m.warmMs).toBeLessThan(WARM_BOOT_MAX_MS);
      const divisor = mode === 'in-thread' ? WARM_VS_COLD_DIVISOR : WARM_VS_POOLED_COLD_DIVISOR;
      expect(m.warmMs).toBeLessThan(m.coldMs / divisor);
      expect(m.warmHeap).toBeLessThan(m.coldHeap * (1 + WARM_HEAP_OVER_COLD_TOLERANCE));
      // The HTTP server's blocking boot takes the same cache: every note from it, the same answers,
      // and the same bounds as the warm deferred boot.
      expect(m.blockingCacheStats).toEqual({
        used: true,
        entriesFromCache: NOTES + 1,
        entriesRead: 0,
        skipped: 0,
      });
      expect(m.blockingTotals).toEqual(m.coldTotals);
      expect(m.blockingWarmMs).toBeLessThan(WARM_BOOT_MAX_MS);
      expect(m.blockingWarmMs).toBeLessThan(m.coldMs / divisor);
      // That boot warms the link graph once the index is ready (after the boot's cache save, when
      // it makes one), so the first call that needs the graph adds no rebuild of its own.
      expect(m.blockingGraph.rebuildsAfterBoot).toBe(1);
      expect(m.blockingGraph.rebuildsAfterCall).toBe(1);
      // The HTTP server listens only after that build (main.ts awaits I/O after the runtime
      // returns, and the warm runs first): the boot until the graph is built is its start.
      expect(m.blockingListenMs).toBeGreaterThan(m.blockingWarmMs);
      expect(m.blockingListenMs).toBeLessThan(BLOCKING_LISTEN_MAX_MS);
    },
  );

  it('answers every list-shaped call within what the strictest client accepts', async () => {
    h = await startHarness(undefined, null, root);
    const harness = h;
    const calls: [string, Record<string, unknown>][] = [
      ['vault_list', { path: '', depth: 3 }],
      ['vault_tags', {}],
      ['vault_links', { path: 'hub.md' }],
      ['vault_query', { where: [{ field: 'status', op: 'eq', value: 'open' }], limit: 500 }],
      ['vault_query', { groupBy: 'owner', countOnly: true }],
      ['vault_query', { groupBy: 'tags' }],
      ['vault_recent', { limit: 200 }],
      ['vault_search', { query: 'ordinary words', limit: 50 }],
      ['vault_search_frontmatter', { field: 'status', equals: 'open' }],
      ['vault_batch_read', { paths: Array.from({ length: 20 }, (_, i) => notePath(i * 1_000)) }],
      ['vault_analytics_summary', {}],
      ['vault_analytics_findings', { category: 'orphan_notes', limit: 100 }],
    ];
    for (const [tool, args] of calls) {
      const t0 = performance.now();
      const r = await harness.call(tool, args);
      const ms = Math.round(performance.now() - t0);
      const chars = JSON.stringify(r.structuredContent ?? r.content).length;
      console.log(
        `[scale] ${tool} ${JSON.stringify(args).slice(0, 60)} → ${chars} chars in ${ms} ms`,
      );
      expect(r.isError, `${tool}: ${JSON.stringify(r.content).slice(0, 300)}`).toBeFalsy();
      expect(chars, tool).toBeLessThanOrEqual(CLIENT_SAFE_RESULT_CHARS);
      expect(ms, `${tool} took ${ms} ms`).toBeLessThan(LIST_CALL_MAX_MS);
      // The first analytics call of the session: it lists the vault and reads nothing (the
      // index has what it checks), so it is held to a bound of its own.
      if (tool === 'vault_analytics_summary') {
        expect(ms, `${tool} took ${ms} ms`).toBeLessThan(ANALYTICS_FIRST_CALL_MAX_MS);
      }
    }
  });
});
