// One test across the pieces: a real runtime over a real vault whose files are changed from
// outside the way a person and their tools change them. When the churn is over, the live index
// must equal a fresh build, the live graph must equal a reference rebuild, and the graph must
// have got there incrementally.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FrontmatterIndex } from '../../src/vault/frontmatter-index.ts';
import { VaultGraph } from '../../src/vault/graph.ts';
import { createLocalRuntime } from '../../src/vault/runtime.ts';
import { startHarness, text } from '../tools/harness.ts';

let root: string;
let outside: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-churn-')));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-churn-out-')));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

async function put(base: string, rel: string, text: string): Promise<void> {
  const file = path.join(base, ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function waitFor(cond: () => Promise<boolean> | boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the index to settle');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const pairs = (index: FrontmatterIndex): [string, string][] =>
  index
    .all()
    .map((e): [string, string] => [e.path, e.hash])
    .sort((a, b) => a[0].localeCompare(b[0]));

describe('a runtime over a vault that is changed from outside', () => {
  it('ends with an index equal to a fresh build and a graph equal to a reference rebuild', async () => {
    for (let i = 0; i < 30; i += 1) {
      await put(root, `f${i % 3}/n${i}.md`, `# N${i}\n[[n${(i + 1) % 30}]] [[hub]]\n`);
    }
    await put(root, 'hub.md', '# hub\n');

    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      reconcileMs: 0, // only the watcher path is exercised
      watchPollMs: 50, // polling: needs no free OS watches and means the same on every system
    });
    try {
      await runtime.adapter.watchReady?.();
      await waitFor(() => runtime.index.reconciledAt !== null); // the pass after the first scan
      runtime.graph.backlinks('hub.md'); // built once, before the churn
      const rebuildsBefore = runtime.graph.stats().rebuilds;

      // --- the churn, from outside ---
      await fs.rename(path.join(root, 'f0'), path.join(root, 'g0')); // a folder renamed
      await put(root, 'f1/new.md', '[[n3]]');
      await fs.rm(path.join(root, 'f1', 'n1.md')); // a note deleted and created again at once
      await put(root, 'f1/n1.md', 'recreated [[hub]]');
      await fs.rename(path.join(root, 'f2', 'n2.md'), path.join(root, 'f2', 'N2.md')); // case only
      await fs.rm(path.join(root, 'f2', 'n5.md')); // a note replaced by a folder of the same name
      await fs.mkdir(path.join(root, 'f2', 'n5.md'));
      await put(root, 'f2/n5.md/inner.md', '[[hub]]');
      await put(root, 'tmpmove/deep/er/x.md', '[[n7]]'); // a tree created and removed at once
      await put(root, 'tmpmove/y.md', '[[x]]');
      await put(outside, 'tree/a/b/z.md', '[[y]]'); // a tree moved in from outside the vault
      await fs.rename(path.join(outside, 'tree'), path.join(root, 'tree'));
      await fs.rm(path.join(root, 'tmpmove'), { recursive: true });
      await put(root, 'f1/n4.md', 'changed [[N2]]'); // an edit
      // one write the way a tool makes it: through the adapter and the index
      const written = await runtime.adapter.write('f1/tool.md', 'tool [[hub]]', {});
      runtime.index.applyNote(written);

      // --- settle: the live index equals a fresh build (true for good once reached) ---
      let fresh = await FrontmatterIndex.build(runtime.adapter);
      await waitFor(async () => {
        fresh = await FrontmatterIndex.build(runtime.adapter);
        return isDeepStrictEqual(pairs(runtime.index), pairs(fresh));
      });
      expect(pairs(runtime.index)).toEqual(pairs(fresh));

      // --- the live graph equals a reference rebuild ---
      const reference = new VaultGraph(fresh, { incremental: false });
      for (const entry of fresh.all()) {
        expect(runtime.graph.backlinks(entry.path), `backlinks of ${entry.path}`).toEqual(
          reference.backlinks(entry.path),
        );
        expect(runtime.graph.outgoing(entry.path), `links of ${entry.path}`).toEqual(
          reference.outgoing(entry.path),
        );
      }
      // ... and it got there without a rebuild from scratch
      expect(runtime.graph.stats().rebuilds).toBe(rebuildsBefore);

      // one reconcile pass changes nothing
      const pass = await runtime.index.reconcile(runtime.adapter);
      expect([pass.refreshed, pass.removed, pass.added]).toEqual([0, 0, 0]);
    } finally {
      await runtime.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------
// The same question with the tools in the mix: seeded random interleavings of tool calls (single
// note and folder moves, writes, appends, deletes) and outside changes (edits, renames, deletes,
// case-only renames), over a runtime with a polling watcher. When the churn is over the live
// index must equal a fresh build and the live graph a reference rebuild, and the graph must have
// got there incrementally.

/** `mixed`: tool calls and every kind of outside change, with a short reconcile period.
 *  `tools`: tool calls and outside edits only, with the reconcile timer OFF, so what the tools
 *  themselves put in the index (a move's rename, a write) has no sweep to hide behind. */
const CASES: { seed: number; mode: 'mixed' | 'tools' }[] = [
  { seed: 1, mode: 'mixed' },
  { seed: 2, mode: 'mixed' },
  { seed: 3, mode: 'mixed' },
  { seed: 11, mode: 'tools' },
  { seed: 12, mode: 'tools' },
  { seed: 13, mode: 'tools' },
];
const OPS = 50;
// What the tools did, counted per mix over all its seeds and asserted once at the end (afterAll),
// not per seed. A disk that ignores case (macOS and Windows by default) changes the run: the
// fixtures `Gamma.md` and `gamma.md` are one file, so every list the generator picks from differs,
// and a write or a move between two spellings of one name is refused where Linux accepts it. A
// per-seed count that holds here with a margin of one could fail there with nothing wrong; a total
// over three seeds, at a third of today's (rounded down), still catches a tool that always
// answers an error.
type Mix = 'mixed' | 'tools';
const MIN_TOTALS: Record<Mix, Record<string, number>> = {
  // today: moves 12, folder moves 9, writes 12, deletes 21, appends 18
  mixed: { vault_move: 4, folder_move: 3, vault_write: 4, vault_delete: 7, vault_append: 6 },
  // today: moves 19, folder moves 23, writes 28, deletes 19, appends 21
  tools: { vault_move: 6, folder_move: 7, vault_write: 9, vault_delete: 6, vault_append: 7 },
};
const totals: Record<Mix, Record<string, number>> = { mixed: {}, tools: {} };
const casesRun: Record<Mix, number> = { mixed: 0, tools: 0 };
const NAMES = ['alpha', 'beta', 'Gamma', 'gamma', 'delta', 'eps', 'zeta', 'hub'];
const FOLDERS = ['a', 'b', 'c/d', 'e'];

/** A small deterministic generator (no Math.random). The same seed makes the same decisions, not
 *  necessarily the same run: which note a tool call finds in the index (and so what the tool does)
 *  can depend on how far the watcher has got by then. The comparison at the end does not. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

/** An outside program saving a file the way editors do: a temp file, then a rename, because a
 *  program writing in place can be read half-written (a known limit, not what this test is
 *  about). On Windows a rename over a file whose handle is held for a moment (the watcher's)
 *  fails EPERM/EBUSY/EACCES: a few short retries, as the adapter's own rename has. */
async function saveAtomically(abs: string, content: string): Promise<void> {
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.save.tmp`);
  await fs.writeFile(tmp, content);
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

/** Whether this temp folder's disk tells `Probe.md` from `probe.md`. A case-only rename behaves
 *  differently on a disk that ignores case (macOS and Windows by default), so such renames are
 *  generated only where the disk keeps case; the rest of the mix runs everywhere. */
async function diskKeepsCase(dir: string): Promise<boolean> {
  const upper = path.join(dir, 'CaseProbe.tmp');
  await fs.writeFile(upper, 'x');
  try {
    await fs.access(path.join(dir, 'caseprobe.tmp'));
    return false;
  } catch {
    return true;
  } finally {
    await fs.rm(upper, { force: true });
  }
}

describe('tool moves, folder moves and outside churn against a rebuild', () => {
  it.each(CASES)(
    'seed $seed ($mode): live index and graph equal a rebuild, built incrementally',
    async ({ seed, mode }) => {
      const r = rng(seed);
      const pick = <T>(items: T[]): T => items[Math.floor(r() * items.length)] as T;
      const body = (): string => {
        // headings change from one version of a note to the next, so anchored links to it re-resolve
        const parts: string[] = [`# H${Math.floor(r() * 3)}`, 'text ^b1'];
        for (const section of ['S0', 'S1', 'S2']) if (r() < 0.5) parts.push(`## ${section}`);
        for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i += 1) {
          const target = pick(NAMES);
          const style = Math.floor(r() * 7);
          if (style === 0) parts.push(`[[${target}]]`);
          else if (style === 1) parts.push(`[[${pick(FOLDERS)}/${target}|al]]`);
          else if (style === 2) parts.push(`[x](${target}.md)`);
          else if (style === 3) parts.push(`[[${target}#H1]]`);
          else if (style === 4) parts.push(`[[${target}#S${Math.floor(r() * 3)}]]`);
          else if (style === 5)
            parts.push(`[[${target}#S${Math.floor(r() * 3)}|a]] [[${target}#^b1]]`);
          else parts.push(`![[${target}]] #tag/${target.toLowerCase()}`);
        }
        return `${parts.join('\n')}\n`;
      };

      // the vault before the runtime starts
      for (const folder of FOLDERS) {
        for (const name of NAMES) {
          if (r() < 0.6) await put(root, `${folder}/${name}.md`, body());
        }
      }
      await put(root, 'hub.md', body());
      const caseKept = await diskKeepsCase(root);

      const h = await startHarness(undefined, null, root, {
        watchPollMs: 60, // polling: needs no free OS watches, the same on every system
        // A short reconcile period, as in the real server (there it is five minutes): a polling
        // watcher cannot see a file that a tool put in the index and an outside program removed
        // again between two scans, so the sweep is part of what keeps the index equal to the disk.
        reconcileMs: mode === 'mixed' ? 1_000 : 0,
      });
      try {
        await h.runtime.adapter.watchReady?.();
        await waitFor(() => h.runtime.index.reconciledAt !== null);
        h.runtime.graph.backlinks('hub.md'); // built once, before the churn
        const rebuildsBefore = h.runtime.graph.stats().rebuilds;

        // The mix may legitimately be refused, for these reasons only: NOT_FOUND, the note (or its
        // folder) was removed or moved by another step; ALREADY_EXISTS, a move's destination was
        // taken by another step; CONFLICT, on a disk that ignores case only (none
        // on Linux), the adapter's case-difference guard (`assertNoCaseConflict`): NAMES holds both `Gamma` and `gamma`, so a write or a move to
        // `c/d/Gamma.md` beside an existing `c/d/gamma.md` is refused. (No call passes
        // `expectedHash`, so there is no hash CONFLICT.) Any other error is a failure of the tool.
        const LEGITIMATE = new Set(['NOT_FOUND', 'ALREADY_EXISTS', 'CONFLICT']);
        const done: Record<string, number> = {};
        const call = async (
          name: string,
          args: Record<string, unknown>,
          kind = name,
        ): Promise<boolean> => {
          const result = await h.call(name, args);
          if (!result.isError) {
            done[kind] = (done[kind] ?? 0) + 1;
            return true;
          }
          const code = (result.structuredContent as { code?: string } | undefined)?.code;
          expect(
            LEGITIMATE.has(code ?? ''),
            `${name} ${JSON.stringify(args)}: ${text(result)}`,
          ).toBe(true);
          return false;
        };

        // The closing steps' own calls are fixed: under `close/` no name differs from another only
        // by case, and each writes a path that is new or the real spelling of an existing note, so
        // on any disk they cannot be refused. They must succeed.
        const must = async (name: string, args: Record<string, unknown>): Promise<void> => {
          const result = await h.call(name, args);
          expect(result.isError, `${name} ${JSON.stringify(args)}: ${text(result)}`).not.toBe(true);
        };

        const notes = async (): Promise<string[]> =>
          (await h.runtime.adapter.list('', { depth: 50, includeDirs: false }))
            .map((e) => e.path)
            .filter((p) => p.endsWith('.md'));
        for (let i = 0; i < OPS; i += 1) {
          const all = await notes();
          if (all.length === 0) break;
          const rel = pick(all);
          const abs = path.join(root, ...rel.split('/'));
          const op = mode === 'tools' ? pick([0, 1, 2, 2, 3, 3, 3, 6, 7]) : Math.floor(r() * 10);
          if (op === 0) {
            const to = `${pick(FOLDERS)}/${pick(NAMES)}${Math.floor(r() * 3)}.md`;
            await call('vault_move', { from: rel, to });
          } else if (op === 1) {
            const dirs = [...new Set(all.map((n) => n.split('/').slice(0, -1).join('/')))].filter(
              (d) => d !== '',
            );
            if (dirs.length > 0) {
              const dir = pick(dirs);
              await call(
                'vault_move',
                { from: dir, to: `${dir.replace(/\//g, '_')}m${i}` },
                'folder_move',
              );
            }
          } else if (op === 2) {
            // half of the writes create a note under a name that links point at: a link goes from
            // unresolved to resolved, from resolved to ambiguous, and back when it goes away again
            const target = r() < 0.5 ? `${pick(FOLDERS)}/${pick(NAMES)}.md` : rel;
            await call('vault_write', { path: target, content: body() });
          } else if (op === 3) {
            await saveAtomically(abs, body()); // an outside edit
          } else if (op === 4) {
            const dst = path.join(root, pick(FOLDERS), `${pick(NAMES)}x.md`);
            await fs.mkdir(path.dirname(dst), { recursive: true });
            await fs.rename(abs, dst).catch(() => {}); // an outside rename
          } else if (op === 5) {
            await fs.rm(abs, { force: true }); // an outside delete
          } else if (op === 6) {
            await call('vault_delete', { path: rel, confirm: true });
          } else if (op === 7) {
            await call('vault_append', { path: rel, content: `[[${pick(NAMES)}]]` });
          } else if (op === 9) {
            // an outside program creates a note under a name that links point at
            const created = path.join(root, pick(FOLDERS), `${pick(NAMES)}.md`);
            await fs.mkdir(path.dirname(created), { recursive: true });
            await saveAtomically(created, body());
          } else if (caseKept) {
            const base = path.basename(abs);
            const flipped =
              base[0] === base[0]?.toUpperCase()
                ? base.toLowerCase()
                : `${base[0]?.toUpperCase()}${base.slice(1)}`;
            await fs.rename(abs, path.join(path.dirname(abs), flipped)).catch(() => {}); // case only
          }
          // vary what the watcher sees between two operations (timing, not synchronisation)
          if (r() < 0.3) await new Promise((resolve) => setTimeout(resolve, Math.floor(r() * 120)));
        }

        // settle: the live index equals a fresh build (true for good once reached: no more churn)
        let fresh = await FrontmatterIndex.build(h.runtime.adapter);
        const settle = async (): Promise<void> => {
          await waitFor(async () => {
            fresh = await FrontmatterIndex.build(h.runtime.adapter);
            return (
              isDeepStrictEqual(pairs(h.runtime.index), pairs(fresh)) &&
              isDeepStrictEqual([...h.runtime.index.assets()].sort(), [...fresh.assets()].sort())
            );
          });
        };
        await settle();
        // Quiet: the watcher has finished with what the tools wrote (it re-reads a file a tool
        // wrote once its own scan sees it, and that re-read would re-resolve the linker too). A
        // quiet period is a bound on how long to look, not a synchronisation the result depends
        // on: a quiet that is too short only weakens what the closing steps can catch.
        const quiet = async (): Promise<void> => {
          let last = -1;
          // Bounded by its own number of looks, after which it simply goes on: going on early only
          // weakens what the closing steps can catch, never makes a green run wrong.
          for (let still = 0, looks = 0; still < 2 && looks < 20; looks += 1) {
            await new Promise((resolve) => setTimeout(resolve, 70));
            still = h.runtime.index.version === last ? still + 1 : 0;
            last = h.runtime.index.version;
          }
        };

        // The fixed closing steps, the same in every seed, so what the random operations did not
        // happen to reach is still reached. Each changes one thing through one tool call and
        // touches nothing else, after the graph has been read in the state before it: only the
        // graph's own re-resolution can get the answer right (no linker is re-read).
        // (a) a note's headings change under an anchored link to it
        const anchored = (): { target: string; heading: string } | undefined => {
          for (const entry of [...fresh.all()].sort((x, y) => x.path.localeCompare(y.path))) {
            for (const b of h.runtime.graph.backlinks(entry.path)) {
              if (b.link.heading && b.source !== entry.path) {
                return { target: entry.path, heading: b.link.heading };
              }
            }
          }
          return undefined;
        };
        let anchor = anchored();
        if (!anchor) {
          await must('vault_write', { path: 'close/target.md', content: '# T\n## S0\n' });
          await must('vault_write', { path: 'close/linker.md', content: '[[target#S0]]\n' });
          await settle();
          anchor = anchored();
        }
        expect(anchor, 'a note with an anchored link to it').toBeDefined();
        const { target, heading } = anchor as { target: string; heading: string };
        await quiet();
        h.runtime.graph.unresolved(); // the graph is current before the change
        const before = (await h.runtime.adapter.read(target)).content;
        const lines = before.split('\n');
        const at = lines.findIndex(
          (l) => l.replace(/^#{1,6}\s+/, '').trim() === heading && l.startsWith('#'),
        );
        const changed =
          at >= 0
            ? lines.map((l, n) => (n === at ? `plain ${heading}` : l)).join('\n') // it goes away
            : `${before}\n## ${heading}\n`; // or comes back
        await must('vault_write', { path: target, content: changed });
        await settle();
        expect(h.runtime.graph.stats().rebuilds).toBe(rebuildsBefore);

        // (b) a note appears under a name an unresolved link already points at
        await must('vault_write', { path: 'close/linker2.md', content: '[[closeghost]]\n' });
        await settle();
        await quiet();
        expect(h.runtime.graph.unresolved().some((u) => u.link.target === 'closeghost')).toBe(true);
        await must('vault_write', { path: 'close/closeghost.md', content: '# G\n' });
        await settle();

        // the tools did their work: a tool that always answered a legitimate-looking error would
        // leave the index and the graph equal to a rebuild and this test green
        casesRun[mode] += 1;
        for (const [kind, n] of Object.entries(done)) {
          totals[mode][kind] = (totals[mode][kind] ?? 0) + n;
        }

        expect(pairs(h.runtime.index)).toEqual(pairs(fresh));

        // the live graph equals a reference rebuild over the files as they are on disk
        const reference = new VaultGraph(fresh, { incremental: false });
        const live = h.runtime.graph;
        for (const entry of fresh.all()) {
          expect(live.backlinks(entry.path), `backlinks of ${entry.path}`).toEqual(
            reference.backlinks(entry.path),
          );
          expect(live.outgoing(entry.path), `links of ${entry.path}`).toEqual(
            reference.outgoing(entry.path),
          );
        }
        expect(live.unresolved()).toEqual(reference.unresolved());
        expect(live.ambiguous()).toEqual(reference.ambiguous());
        expect(live.tags()).toEqual(reference.tags());
        for (const name of NAMES) {
          for (const from of ['hub.md', 'a/x.md', 'c/d/y.md']) {
            expect(live.resolve(name, from), `resolve ${name} from ${from}`).toEqual(
              reference.resolve(name, from),
            );
          }
        }
        // ... and it got there without a rebuild from scratch, so the comparison means something
        expect(live.stats().rebuilds).toBe(rebuildsBefore);
      } finally {
        await h.close();
      }
    },
    60_000,
  );

  afterAll(() => {
    // only for a mix whose cases all ran (a run filtered to one seed has no total to speak of)
    for (const mix of ['mixed', 'tools'] as const) {
      if (casesRun[mix] !== CASES.filter((c) => c.mode === mix).length) continue;
      for (const [kind, least] of Object.entries(MIN_TOTALS[mix])) {
        expect(totals[mix][kind] ?? 0, `${mix}: successful ${kind}`).toBeGreaterThanOrEqual(least);
      }
    }
  });
});
