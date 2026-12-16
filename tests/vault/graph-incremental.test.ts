import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256hex } from '../../src/auth/hash.ts';
import { splitFrontmatter } from '../../src/storage/frontmatter.ts';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import { type MovePlan, planMove, replanInLock } from '../../src/tools/move.ts';
import type { ToolContext } from '../../src/tools/register.ts';
import { FrontmatterIndex, type IndexEntry } from '../../src/vault/frontmatter-index.ts';
import { INTERN_FLOOR, MAX_INCREMENTAL_CHANGES, VaultGraph } from '../../src/vault/graph.ts';
import { SOURCE_SET_THRESHOLD } from '../../src/vault/graph-incremental.ts';
import { parseNote } from '../../src/vault/note-parse.ts';
import type { VaultRuntime } from '../../src/vault/runtime.ts';

function entry(p: string, content: string): IndexEntry {
  const { frontmatter, body, hasFrontmatter } = splitFrontmatter(content);
  return {
    path: p,
    frontmatter,
    hasFrontmatter,
    size: content.length,
    modifiedAt: '2026-01-01T00:00:00.000Z',
    hash: sha256hex(content),
    ...parseNote(content, frontmatter, body),
  };
}

/** Small deterministic PRNG (mulberry32). */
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

interface Spec {
  links: string[];
  headings: string[];
  blocks: string[];
  fmTags: string[];
  inlineTags: string[];
}

function render(spec: Spec): string {
  const fm =
    spec.fmTags.length > 0
      ? `---\ntags:\n${spec.fmTags.map((t) => `  - ${t}`).join('\n')}\n---\n`
      : '';
  const heads = spec.headings.map((h) => `## ${h}\n`).join('');
  const blocks = spec.blocks.map((b) => `text ^${b}\n`).join('');
  const inline = spec.inlineTags.map((t) => `#${t}`).join(' ');
  return `${fm}${heads}${blocks}${inline}\n${spec.links.join('\n')}\n`;
}

const FOLDERS = ['', 'a/', 'b/', 'c/d/', 'A/'];
const NAMES = [
  'alpha',
  'Alpha',
  'beta',
  'gamma',
  'delta',
  'note',
  'Note',
  'index',
  'x',
  'y',
  'eta',
  'zeta',
  'Zeta',
  'theta',
];
const ASSET_NAMES = ['pic.png', 'Pic.png', 'doc.pdf', 'a.canvas', 'alpha.canvas', 'img.JPG'];
const ASSET_FOLDERS = ['', 'img/', 'files/', 'Img/'];
const HEADINGS = ['Intro', 'intro', 'Setup', 'Deep', 'Sec'];
const BLOCKS = ['b1', 'B1', 'b2', 'zz'];
const TAGS = [
  'proj',
  'Proj',
  'proj/x',
  'proj/x/y',
  'Proj/X',
  'misc',
  'area/one',
  'area/Two',
  'solo',
];
const ANCHORS = ['', '', '', '#Intro', '#setup', '#Sec', '#^b1', '#^b2', '#^nope', '#Nope'];

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)] as T;
}

function randomNotePath(r: () => number): string {
  return `${pick(r, FOLDERS)}${pick(r, NAMES)}.md`;
}

function randomAssetPath(r: () => number): string {
  return `${pick(r, ASSET_FOLDERS)}${pick(r, ASSET_NAMES)}`;
}

function randomLink(r: () => number): string {
  const embed = r() < 0.2 ? '!' : '';
  const kind = r();
  let target: string;
  if (kind < 0.35) target = pick(r, NAMES);
  else if (kind < 0.5) target = `${pick(r, FOLDERS)}${pick(r, NAMES)}`;
  else if (kind < 0.58) target = `./${pick(r, FOLDERS)}${pick(r, NAMES)}`;
  else if (kind < 0.7) target = pick(r, ASSET_NAMES);
  else if (kind < 0.78) target = randomAssetPath(r);
  else if (kind < 0.84) target = '';
  else if (kind < 0.9) target = `${pick(r, NAMES)}.md`;
  else target = `missing${Math.floor(r() * 4)}`;
  const anchor = pick(r, ANCHORS);
  if (r() < 0.2)
    return `${embed}[text](${target.includes(' ') ? `<${target}>` : target}.md${anchor})`;
  return `${embed}[[${target}${anchor}${r() < 0.2 ? '|alias' : ''}]]`;
}

function randomSpec(r: () => number): Spec {
  const n = Math.floor(r() * 6);
  const some = <T>(xs: readonly T[], max: number): T[] =>
    Array.from({ length: Math.floor(r() * (max + 1)) }, () => pick(r, xs));
  return {
    links: Array.from({ length: n }, () => randomLink(r)),
    headings: some(HEADINGS, 3),
    blocks: some(BLOCKS, 2),
    fmTags: some(TAGS, 2),
    inlineTags: some(TAGS, 3),
  };
}

const PROBES = [
  'alpha',
  'Alpha',
  'a/alpha',
  './a/alpha',
  'b/beta.md',
  'note',
  'index',
  'pic.png',
  'img/pic.png',
  'Img/Pic.png',
  'doc.pdf',
  'alpha.canvas',
  'missing0',
  'c/d/x',
  '',
];
const PROBE_ANCHORS = [undefined, { heading: 'Intro' }, { block: 'b1' }, { heading: 'Nope' }];

let root: string;
let index: FrontmatterIndex;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-graph-inc-'));
  const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
  index = await FrontmatterIndex.build(vault);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** `toEqual`, but only paid for on a mismatch (a 600-operation run makes ~10^6 comparisons). */
function same(actual: unknown, expected: unknown, message: string): void {
  if (!isDeepStrictEqual(actual, expected)) expect(actual, message).toEqual(expected);
}

function compare(inc: VaultGraph, label: string): void {
  const ref = new VaultGraph(index, { incremental: false });
  const paths = new Set<string>([...index.all().map((e) => e.path), ...index.assets()]);
  for (const f of FOLDERS) for (const n of NAMES) paths.add(`${f}${n}.md`);
  const say = (what: string) => `${label}: ${what}`;
  for (const p of [...paths].sort()) {
    same(inc.outgoing(p), ref.outgoing(p), say(`outgoing ${p}`));
    same(inc.resolutionsOf(p), ref.resolutionsOf(p), say(`resolutionsOf ${p}`));
    same(inc.backlinks(p), ref.backlinks(p), say(`backlinks ${p}`));
    same(inc.embedsOf(p), ref.embedsOf(p), say(`embedsOf ${p}`));
    // backlinkCount and backlinkSources agree with backlinks(), for both implementations
    for (const [mode, g] of [
      ['incremental', inc],
      ['reference', ref],
    ] as const) {
      const listed = g.backlinks(p);
      same(g.backlinkCount(p), listed.length, say(`${mode} backlinkCount ${p}`));
      const sources = [...new Set(listed.map((b) => b.source))];
      same(g.backlinkSources(p), sources, say(`${mode} backlinkSources ${p}`));
    }
  }
  for (const from of ['alpha.md', 'a/beta.md']) {
    for (const t of PROBES) {
      for (const a of PROBE_ANCHORS) {
        same(inc.resolve(t, from, a), ref.resolve(t, from, a), say(`resolve ${t} from ${from}`));
      }
    }
  }
  const tags = ref.tags();
  same(inc.tags(), tags, say('tags'));
  const keys = new Set<string>(['nothere', 'PROJ', 'Area']);
  for (const t of tags) keys.add(t.tag);
  for (const k of keys) {
    for (const nested of [true, false]) {
      same(
        inc.notesWithTag(k, nested),
        ref.notesWithTag(k, nested),
        say(`notesWithTag ${k} ${nested}`),
      );
    }
  }
  same(inc.orphans(), ref.orphans(), say('orphans'));
  same(inc.hubs(), ref.hubs(), say('hubs'));
  same(inc.unresolved(), ref.unresolved(), say('unresolved'));
  same(inc.ambiguous(), ref.ambiguous(), say('ambiguous'));
}

/** One random operation on the index (and the test's own spec table); returns its name. */
function randomOp(
  r: () => number,
  specs: Map<string, Spec>,
  put: (p: string, spec: Spec) => void,
): string {
  const paths = [...specs.keys()].sort();
  const existing = pick(r, paths);
  const kind = r();
  let name: string;
  if (kind < 0.25) {
    const spec = structuredClone(specs.get(existing) as Spec);
    const field = pick(r, ['links', 'headings', 'blocks', 'fmTags', 'inlineTags'] as const);
    spec[field] = randomSpec(r)[field];
    put(existing, spec);
    name = `replace ${field} of ${existing}`;
  } else if (kind < 0.35) {
    const spec = specs.get(existing) as Spec;
    index.upsert(entry(existing, render(spec))); // same content, new entry object
    name = `re-upsert ${existing}`;
  } else if (kind < 0.47) {
    const p = randomNotePath(r);
    put(p, randomSpec(r));
    name = `add ${p}`;
  } else if (kind < 0.57 && specs.size > 20) {
    index.remove(existing);
    specs.delete(existing);
    name = `remove ${existing}`;
  } else if (kind < 0.72) {
    const mode = r();
    let to: string;
    if (mode < 0.4) to = `${pick(r, FOLDERS)}moved${Math.floor(r() * 5)}.md`;
    else if (mode < 0.7) to = randomNotePath(r);
    else {
      const base = existing.replace(/[^/]*$/, '');
      const file = existing.slice(base.length);
      to = `${base}${file === file.toLowerCase() ? file.toUpperCase().replace('.MD', '.md') : file.toLowerCase()}`;
    }
    if (to !== existing) {
      const spec = specs.get(existing) as Spec;
      index.rename(existing, to);
      specs.delete(existing);
      specs.set(to, spec);
    }
    name = `rename ${existing} -> ${to}`;
  } else if (kind < 0.8) {
    const p = randomAssetPath(r);
    index.addAsset(p);
    name = `addAsset ${p}`;
  } else if (kind < 0.9) {
    const p = randomAssetPath(r);
    index.removeAsset(p);
    name = `removeAsset ${p}`;
  } else {
    const from = randomAssetPath(r);
    const to = randomAssetPath(r);
    index.renameAsset(from, to);
    name = `renameAsset ${from} -> ${to}`;
  }
  return name;
}

describe('incremental graph equals a full rebuild', () => {
  for (const seed of [1, 7, 20260101]) {
    it(`seed ${seed}: 600 random operations`, () => {
      const r = prng(seed);
      const specs = new Map<string, Spec>();
      const put = (p: string, spec: Spec) => {
        specs.set(p, spec);
        index.upsert(entry(p, render(spec)));
      };
      while (specs.size < 60) put(randomNotePath(r), randomSpec(r));
      for (let i = 0; i < 8; i += 1) index.addAsset(randomAssetPath(r));

      const inc = new VaultGraph(index);
      compare(inc, `seed ${seed} initial`);

      const OPS = 600;
      for (let op = 1; op <= OPS; op += 1) {
        const name = randomOp(r, specs, put);
        compare(inc, `seed ${seed} op ${op} (${name})`);
      }
      const stats = inc.stats();
      expect(stats.rebuilds).toBe(1);
      expect(stats.updates).toBeGreaterThanOrEqual(450);
    });
  }

  for (const seed of [3, 11, 424242]) {
    it(`seed ${seed}: 600 random operations applied in batches of 1 to 6`, () => {
      const r = prng(seed);
      const specs = new Map<string, Spec>();
      const put = (p: string, spec: Spec) => {
        specs.set(p, spec);
        index.upsert(entry(p, render(spec)));
      };
      while (specs.size < 60) put(randomNotePath(r), randomSpec(r));
      for (let i = 0; i < 8; i += 1) index.addAsset(randomAssetPath(r));

      const inc = new VaultGraph(index);
      compare(inc, `seed ${seed} initial`);

      let done = 0;
      let batch = 0;
      while (done < 600) {
        batch += 1;
        const size = 1 + Math.floor(r() * 6);
        const names: string[] = [];
        for (let i = 0; i < size; i += 1) names.push(randomOp(r, specs, put));
        done += size;
        compare(inc, `seed ${seed} batch ${batch} (${names.join('; ')})`);
      }
      expect(inc.stats().rebuilds).toBe(1);
      expect(inc.stats().updates).toBeGreaterThanOrEqual(100);
    });
  }

  it('bounds the token intern map when many distinct link targets pass through', () => {
    index.upsert(entry('hub.md', '[[x]]'));
    index.upsert(entry('x.md', 'x'));
    const inc = new VaultGraph(index);
    inc.orphans();
    for (let i = 0; i < INTERN_FLOOR + 2000; i += 1) {
      index.upsert(entry('hub.md', `[[short-lived-${i}]] [[x]]`));
      inc.orphans();
    }
    compare(inc, 'after churn');
    const stats = inc.stats();
    expect(stats.rebuilds).toBe(1);
    // The table is private; its size is the one thing this test needs from it.
    const interned = (inc as unknown as { incremental: { interned: Map<string, string> } })
      .incremental.interned;
    // live tokens here: 2 (`b:x`, and the one `hub.md` link at the end)
    expect(interned.size).toBeLessThanOrEqual(INTERN_FLOOR);
  });

  it('does not walk the dependency records on a write that adds no tokens', () => {
    const links = Array.from({ length: INTERN_FLOOR + 500 }, (_, i) => `[[target-${i}]]`);
    index.upsert(entry('big.md', links.join(' ')));
    index.upsert(entry('small.md', '[[target-1]]'));
    const inc = new VaultGraph(index);
    inc.orphans();
    const table = () =>
      (inc as unknown as { incremental: { interned: Map<string, string> } }).incremental.interned;
    expect(table().size).toBeGreaterThan(INTERN_FLOOR);
    const before = table();
    for (let i = 0; i < 20; i += 1) {
      index.upsert(entry('small.md', i % 2 === 0 ? '[[target-2]]' : '[[target-1]]'));
      inc.orphans();
    }
    expect(table()).toBe(before); // a prune would have replaced the table
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 20 });
    compare(inc, 'after quiet writes');
  });

  it('batches several changes between two queries into one update', () => {
    const r = prng(5);
    for (let i = 0; i < 20; i += 1) index.upsert(entry(randomNotePath(r), render(randomSpec(r))));
    const inc = new VaultGraph(index);
    compare(inc, 'initial');
    for (let i = 0; i < 25; i += 1) {
      index.upsert(entry(randomNotePath(r), render(randomSpec(r))));
      index.addAsset(randomAssetPath(r));
      index.remove(randomNotePath(r));
    }
    compare(inc, 'after batch');
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 1 });
  });

  it('rebuilds once, and stays correct, when more than MAX_INCREMENTAL_CHANGES changed', () => {
    index.upsert(entry('a.md', '[[b]]'));
    index.upsert(entry('b.md', 'x'));
    const inc = new VaultGraph(index);
    expect(inc.backlinks('b.md')).toHaveLength(1);
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 0 });
    for (let i = 0; i <= MAX_INCREMENTAL_CHANGES; i += 1) index.upsert(entry(`n/${i}.md`, '[[a]]'));
    expect(inc.backlinks('a.md')).toHaveLength(MAX_INCREMENTAL_CHANGES + 1);
    expect(inc.stats()).toEqual({ rebuilds: 2, updates: 0 });
    compare(inc, 'after overflow');
  });

  it('a graph created with incremental: false rebuilds on every version change', () => {
    index.upsert(entry('a.md', '[[b]]'));
    const g = new VaultGraph(index, { incremental: false });
    g.orphans();
    index.upsert(entry('b.md', 'x'));
    g.orphans();
    index.upsert(entry('c.md', 'x'));
    g.orphans();
    expect(g.stats()).toEqual({ rebuilds: 3, updates: 0 });
  });

  it('refresh() discards the derived state and rebuilds now', () => {
    index.upsert(entry('a.md', '[[b]]'));
    const g = new VaultGraph(index);
    g.orphans();
    g.refresh();
    expect(g.stats().rebuilds).toBe(2);
    g.orphans();
    expect(g.stats().rebuilds).toBe(2);
  });
});

describe('the compact link tables', () => {
  type Held = { incremental: { backlinksBySource: Map<string, { sources: unknown }> } };

  /** How the incremental tables hold one target's sources: one string, an array, or a Set. */
  function heldAs(inc: VaultGraph, target: string): string {
    const record = (inc as unknown as Held).incremental.backlinksBySource.get(target);
    if (!record) return 'nothing';
    if (typeof record.sources === 'string') return 'one string';
    if (Array.isArray(record.sources)) return `an array of ${record.sources.length}`;
    if (record.sources instanceof Set) return `a set of ${record.sources.size}`;
    return 'something else';
  }

  const expectedHold = (sources: number): string =>
    sources === 0
      ? 'nothing'
      : sources === 1
        ? 'one string'
        : sources <= SOURCE_SET_THRESHOLD
          ? `an array of ${sources}`
          : `a set of ${sources}`;

  it('a target that crosses SOURCE_SET_THRESHOLD up and down equals the reference after every step', () => {
    index.upsert(entry('t.md', '# Intro\ntext ^b1\n'));
    const inc = new VaultGraph(index);
    compare(inc, 'start');
    const n = SOURCE_SET_THRESHOLD + 3;
    // Added out of path order, so backlinks() has to sort them; some sources link more than once.
    const sources = Array.from(
      { length: n },
      (_, i) => `s/${String((i * 7) % n).padStart(2, '0')}.md`,
    );
    const linking = new Set<string>();
    const step = (label: string) => {
      compare(inc, label);
      expect(heldAs(inc, 't.md'), label).toBe(expectedHold(linking.size));
    };
    for (const [i, s] of sources.entries()) {
      index.upsert(entry(s, i % 3 === 0 ? '[[t]] [[t#Intro]] ![[t]]' : 'see [[t]]'));
      linking.add(s);
      step(`add ${s}`);
    }
    // The target links to itself: a source like any other for backlinks(), not for hubs().
    index.upsert(entry('t.md', '# Intro\ntext ^b1\n[[t#^b1]]'));
    linking.add('t.md');
    step('t.md links to itself');
    // A source drops its link and gets it back while the target is held as a Set.
    const [first] = sources as [string];
    index.upsert(entry(first, 'no link any more'));
    linking.delete(first);
    step(`unlink ${first}`);
    index.upsert(entry(first, '[[t]] [[t]]'));
    linking.add(first);
    step(`link ${first} again`);
    // The target's headings change: its anchored backlinks resolve again.
    index.upsert(entry('t.md', '# Other\n[[t#^b1]]'));
    step('t.md headings changed');
    for (const s of [...sources].reverse()) {
      index.remove(s);
      linking.delete(s);
      step(`remove ${s}`);
    }
    index.upsert(entry('t.md', '# Other\n'));
    linking.delete('t.md');
    step('t.md no longer links to itself');
    expect(inc.stats().rebuilds).toBe(1);
  });

  it("backlinks()[i].link is the index entry's own LinkRef object", () => {
    index.upsert(entry('t.md', '# Intro\n'));
    index.upsert(entry('a.md', '[[t]] text [[t#Intro]]'));
    index.upsert(entry('b.md', '![[t]]'));
    const inc = new VaultGraph(index);
    const check = () => {
      const a = index.get('a.md') as IndexEntry;
      const b = index.get('b.md') as IndexEntry;
      const listed = inc.backlinks('t.md');
      expect(listed.map((x) => x.source)).toEqual(['a.md', 'a.md', 'b.md']);
      expect(listed[0]?.link).toBe(a.links[0]);
      expect(listed[1]?.link).toBe(a.links[1]);
      expect(listed[2]?.link).toBe(b.links[0]);
      const out = inc.outgoing('a.md');
      expect(out[0]?.link).toBe(a.links[0]);
      expect(out[1]?.link).toBe(a.links[1]);
    };
    check();
    index.upsert(entry('b.md', 'changed ![[t]]'));
    index.upsert(entry('a.md', '[[t]] changed [[t#Intro]]'));
    check();
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 1 });
  });

  it('shared resolutions are frozen', () => {
    index.upsert(entry('t.md', '# Intro\n'));
    index.upsert(entry('a.md', '[[t]] [[missing]] [[t#Intro]]'));
    index.upsert(entry('b.md', '[[t]] [[gone]] [[t#Intro]]'));
    const inc = new VaultGraph(index);
    const a = inc.outgoing('a.md').map((rl) => rl.resolution);
    const b = inc.outgoing('b.md').map((rl) => rl.resolution);
    expect(a[0]).toBe(b[0]); // resolved, no anchor: one object per target
    expect(a[1]).toBe(b[1]); // unresolved: one object for every link
    expect(a[2]).toEqual({ status: 'resolved', path: 't.md', anchorFound: true });
    for (const shared of [a[0], a[1]]) {
      expect(Object.isFrozen(shared)).toBe(true);
      expect(() => {
        (shared as { status: string }).status = 'ambiguous';
      }).toThrow(TypeError);
    }
    expect(a[0]).toEqual({ status: 'resolved', path: 't.md' });
    expect(a[1]).toEqual({ status: 'unresolved' });
  });
});

// The tag tables are rebuilt only when `applyPending` reports a tag change, so each case below
// changes one existing note (no note added or removed, which marks the tags stale on its own),
// goes through an incremental update, and checks the result against a full rebuild.
describe('a changed note marks the tag tables stale when its tags differ', () => {
  const fm = (tags: string[], body: string) =>
    `---\ntags:\n${tags.map((t) => `  - ${t}`).join('\n')}\n---\n${body}\n`;

  it('a note without tags gains one', () => {
    index.upsert(entry('a.md', 'no tags here\n'));
    index.upsert(entry('b.md', '#keep\n'));
    const inc = new VaultGraph(index);
    compare(inc, 'before');
    index.upsert(entry('a.md', 'now tagged #keep #fresh\n'));
    compare(inc, 'after a.md gained #keep and #fresh');
    expect(inc.tags().map((t) => t.tag)).toContain('fresh');
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 1 });
  });

  it('a note loses its only tag', () => {
    index.upsert(entry('a.md', 'tagged #solo\n'));
    index.upsert(entry('b.md', '#keep\n'));
    const inc = new VaultGraph(index);
    compare(inc, 'before');
    index.upsert(entry('a.md', 'no tags any more\n'));
    compare(inc, 'after a.md lost #solo');
    expect(inc.tags().map((t) => t.tag)).not.toContain('solo');
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 1 });
  });

  it('a tag moves between frontmatter and inline, and back', () => {
    index.upsert(entry('a.md', fm(['proj'], 'body')));
    index.upsert(entry('b.md', '#keep\n'));
    const inc = new VaultGraph(index);
    compare(inc, 'before');
    index.upsert(entry('a.md', 'body #proj\n'));
    compare(inc, 'after proj moved from frontmatter to inline');
    expect(inc.notesWithTag('proj')).toEqual([{ path: 'a.md', sources: ['inline'] }]);
    index.upsert(entry('a.md', fm(['proj'], 'body')));
    compare(inc, 'after proj moved back to frontmatter');
    expect(inc.notesWithTag('proj')).toEqual([{ path: 'a.md', sources: ['frontmatter'] }]);
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 2 });
  });

  it('a nested tag appears, bringing a parent with no literal occurrence, and disappears', () => {
    index.upsert(entry('a.md', 'tagged #misc\n'));
    index.upsert(entry('b.md', '#keep\n'));
    const inc = new VaultGraph(index);
    compare(inc, 'before');
    index.upsert(entry('a.md', 'tagged #area/one\n'));
    compare(inc, 'after #misc became #area/one');
    expect(inc.tags().find((t) => t.tag === 'area')).toMatchObject({ count: 1, nested: false });
    index.upsert(entry('a.md', 'tagged #misc\n'));
    compare(inc, 'after #area/one became #misc again');
    expect(inc.tags().map((t) => t.tag)).not.toContain('area');
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 2 });
  });
});

describe('memory held between two queries', () => {
  type Held = {
    incremental: {
      seen: Map<string, IndexEntry>;
      outgoingByPath: Map<string, unknown>;
      backlinksBySource: Map<string, unknown>;
      deps: Map<string, unknown>;
    };
  };

  it('an overflow releases every replaced entry before the next query', () => {
    const n = MAX_INCREMENTAL_CHANGES + 10;
    for (let i = 0; i < n; i += 1) index.upsert(entry(`n/${i}.md`, `v0 [[n/${(i + 1) % n}]] #t`));
    const inc = new VaultGraph(index);
    compare(inc, 'built');
    const held = (inc as unknown as Held).incremental;
    expect(held.seen.size).toBe(n);
    const old = new Set(index.all());

    // Every note replaced, no query in between: more paths than the cap.
    for (let i = 0; i < n; i += 1) index.upsert(entry(`n/${i}.md`, `v1 [[n/${i}]] #u`));
    for (const e of held.seen.values()) expect(old.has(e)).toBe(false);
    expect(held.seen.size).toBe(0);
    expect(held.outgoingByPath.size).toBe(0);
    expect(held.backlinksBySource.size).toBe(0);
    expect(held.deps.size).toBe(0);

    compare(inc, 'after the overflow');
    expect(inc.stats()).toEqual({ rebuilds: 2, updates: 0 });
  });

  it('below the cap, one replaced entry per pending path is held, and the update releases it', () => {
    for (let i = 0; i < 50; i += 1) index.upsert(entry(`n/${i}.md`, `v0 [[n/${(i + 1) % 50}]]`));
    const inc = new VaultGraph(index);
    compare(inc, 'built');
    const held = (inc as unknown as Held).incremental;
    const old = new Set(index.all());
    for (let i = 0; i < 20; i += 1) index.upsert(entry(`n/${i}.md`, `v1 [[n/${i}]]`));
    const stale = [...held.seen.values()].filter((e) => old.has(e) && index.get(e.path) !== e);
    expect(stale).toHaveLength(20);
    compare(inc, 'after the update');
    expect([...held.seen.values()].filter((e) => index.get(e.path) !== e)).toHaveLength(0);
    expect(inc.stats()).toEqual({ rebuilds: 1, updates: 1 });
  });
});

// vault_move plans its link rewrites from the incremental graph as it stands (no full rebuild
// first, ADR 0010 decision 7). This is the belt that replaced the rebuild: after random churn with
// no graph query in between, the complete plan (every source, its hash, every link with its
// offsets, every new path, the lock set, what is refused) equals the plan after a full rebuild.
describe('the move planner reads the incremental graph as a full rebuild would', () => {
  /** What a plan decides, in a comparable form. */
  function shape(first: MovePlan, plan: MovePlan) {
    return {
      lockPaths: [...first.lockPaths].sort(),
      moved: plan.moved,
      singleFile: plan.singleFile,
      failed: plan.failed,
      rewrites: [...plan.rewritesBySource].map(([source, { hash, rewrites }]) => ({
        source,
        hash,
        rewrites,
      })),
    };
  }

  /** The folder's content, as manage.ts's entriesUnder reads it. */
  function under(prefix: string): { path: string; kind: 'note' | 'asset' }[] {
    const inside = (p: string) => p.startsWith(`${prefix}/`);
    return [
      ...index
        .all()
        .filter((e) => inside(e.path))
        .map((e) => ({ path: e.path, kind: 'note' as const })),
      ...[...index.assets()].filter(inside).map((p) => ({ path: p, kind: 'asset' as const })),
    ];
  }

  /**
   * One seed: a vault, the graph built once, random churn through the index with no query, then
   * a random move planned from the graph as production plans it, and planned again after a full
   * rebuild. `overflow` adds more changed paths than the pending cap: the plan then comes from a
   * rebuild too, so those seeds check the rebuild path, not the incremental one.
   */
  async function plannerSeed(seed: number, overflow: boolean): Promise<void> {
    const r = prng(seed * 7919);
    const specs = new Map<string, Spec>();
    const put = (p: string, spec: Spec) => {
      specs.set(p, spec);
      index.upsert(entry(p, render(spec)));
    };
    while (specs.size < 60) put(randomNotePath(r), randomSpec(r));
    for (let i = 0; i < 8; i += 1) index.addAsset(randomAssetPath(r));

    const graph = new VaultGraph(index);
    graph.orphans(); // built once; from here on nothing queries it before the plan
    const adapter = await LocalFSAdapter.create(root, { ripgrepPath: null });
    const warnings: unknown[] = [];
    const tc = {
      runtime: { index, graph, adapter } as unknown as VaultRuntime,
      log: (e: unknown) => warnings.push(e),
      warn: (m: string) => warnings.push(m),
      readOnly: false,
    } satisfies ToolContext;

    const batches = 1 + Math.floor(r() * 4);
    for (let b = 0; b < batches; b += 1) {
      const size = 1 + Math.floor(r() * 40);
      for (let i = 0; i < size; i += 1) randomOp(r, specs, put);
    }
    if (overflow) {
      for (let i = 0; i <= MAX_INCREMENTAL_CHANGES; i += 1) {
        index.upsert(entry(`bulk/${i}.md`, `[[${pick(r, NAMES)}]] [[a/${pick(r, NAMES)}#Intro]]`));
      }
    }

    // The move's source is chosen among what something links to, read from a separate
    // reference graph (querying it leaves the incremental one untouched).
    const ref = new VaultGraph(index, { incremental: false });
    const linked = (p: string) => ref.backlinks(p).some((b) => b.link.target !== '');
    const notes = [...specs.keys()].sort().filter(linked);
    const assets = [...index.assets()].sort().filter(linked);
    const folders = ['a', 'A', 'b', 'c', 'c/d'].filter((f) => under(f).some((e) => linked(e.path)));
    const kind = r();
    let src: string;
    let dst: string;
    if ((kind < 0.5 || (folders.length === 0 && assets.length === 0)) && notes.length > 0) {
      src = pick(r, notes);
      dst = `moved/${src.replace(/\//g, '-')}`;
    } else if ((kind < 0.8 || assets.length === 0) && folders.length > 0) {
      src = pick(r, folders);
      dst = `moved-${src.replace(/\//g, '-')}`;
    } else {
      src = pick(r, assets.length > 0 ? assets : [...index.assets()].sort());
      dst = `moved/${src.replace(/\//g, '-')}`;
    }

    const incFirst = await planMove(tc, src, dst, under(src), undefined);
    const incremental = shape(incFirst, replanInLock(tc, incFirst, under(src)));
    const rebuildsBefore = graph.stats().rebuilds;
    graph.refresh();
    const refFirst = await planMove(tc, src, dst, under(src), undefined);
    const reference = shape(refFirst, replanInLock(tc, refFirst, under(src)));

    expect(incremental, `seed ${seed}: move ${src} -> ${dst}`).toEqual(reference);
    expect(warnings).toEqual([]);
    // The plan came from the incremental path (one rebuild: the first build), or, past the
    // cap, from the rebuild the overflow forces.
    expect(rebuildsBefore).toBe(overflow ? 2 : 1);
  }

  // Each seed stays on the incremental path (asserted above). Two deliberate breaks of the
  // incremental update (no dirtying by token; a changed note not re-resolved) failed 24 and 30 of
  // these 120 seeds; with the first twelve alone each failed one.
  for (let seed = 1; seed <= 120; seed += 1) {
    it(`incremental path, seed ${seed}`, () => plannerSeed(seed, false));
  }
  for (const seed of [1001, 1002, 1003]) {
    it(`rebuild path (past the pending cap), seed ${seed}`, () => plannerSeed(seed, true));
  }
});
