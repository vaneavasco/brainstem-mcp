import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256hex } from '../../src/auth/hash.ts';
import { splitFrontmatter } from '../../src/storage/frontmatter.ts';
import { MAX_QUERY_RESULT_CHARS } from '../../src/storage/limits.ts';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import { VaultError } from '../../src/storage/types.ts';
import { FrontmatterIndex, type IndexEntry } from '../../src/vault/frontmatter-index.ts';
import { VaultGraph } from '../../src/vault/graph.ts';
import { parseNote } from '../../src/vault/note-parse.ts';
import { evaluateQuery, fieldValue, type Query } from '../../src/vault/query.ts';

/** Builds an IndexEntry by hand the way FrontmatterIndex.fromNote() would, without a real file. */
function entry(
  p: string,
  content: string,
  opts?: { modifiedAt?: string; size?: number },
): IndexEntry {
  const { frontmatter, body, hasFrontmatter } = splitFrontmatter(content);
  return {
    path: p,
    frontmatter,
    hasFrontmatter,
    size: opts?.size ?? content.length,
    modifiedAt: opts?.modifiedAt ?? '2026-01-01T00:00:00.000Z',
    hash: sha256hex(content),
    ...parseNote(content, frontmatter, body),
  };
}

let root: string;
let index: FrontmatterIndex;
let graph: VaultGraph;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-query-'));
  const vault = await LocalFSAdapter.create(root, { ripgrepPath: null });
  index = await FrontmatterIndex.build(vault); // empty vault; entries are added by hand below

  index.upsert(
    entry(
      'notes/a.md',
      '---\nstatus: Active\npriority: 3\ndue: 2026-01-05\nowners:\n  - Alice\n  - Bob\n---\n#proj/x [[b]]',
      { modifiedAt: '2026-01-10T00:00:00.000Z' },
    ),
  );
  index.upsert(
    entry(
      'notes/b.md',
      '---\nstatus: inactive\npriority: 5\ndue: 2026-02-10\nowners:\n  - Carol\ntags:\n  - proj\n---\ntext',
      { modifiedAt: '2026-02-01T00:00:00.000Z' },
    ),
  );
  index.upsert(
    entry('notes/c.md', 'no frontmatter here', { modifiedAt: '2026-03-01T00:00:00.000Z' }),
  );
  index.upsert(
    entry('archive/d.md', '---\nstatus: Active\npriority: 1\n---\narchived', {
      modifiedAt: '2025-12-01T00:00:00.000Z',
    }),
  );

  graph = new VaultGraph(index);
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function run(q: Query) {
  return evaluateQuery(index.all(), graph, q);
}

function paths(r: ReturnType<typeof run>): string[] {
  return r.rows.map((row) => row.path).sort();
}

describe('fieldValue — virtual fields', () => {
  it('resolves every virtual field', () => {
    const a = index.get('notes/a.md');
    if (!a) throw new Error('fixture missing');
    expect(fieldValue(a, graph, 'path')).toBe('notes/a.md');
    expect(fieldValue(a, graph, 'basename')).toBe('a');
    expect(fieldValue(a, graph, 'folder')).toBe('notes');
    expect(fieldValue(a, graph, 'modifiedAt')).toBe('2026-01-10T00:00:00.000Z');
    expect(fieldValue(a, graph, 'size')).toBe(a.size);
    expect(fieldValue(a, graph, 'wordCount')).toBe(a.wordCount);
    expect(fieldValue(a, graph, 'hash')).toBe(a.hash);
    expect(fieldValue(a, graph, 'tags')).toEqual(['proj/x']);
    expect(fieldValue(a, graph, 'outgoing')).toBe(1);
    expect(fieldValue(a, graph, 'outgoingPaths')).toEqual(['notes/b.md']);

    const b = index.get('notes/b.md');
    if (!b) throw new Error('fixture missing');
    expect(fieldValue(b, graph, 'backlinks')).toBe(1);
    expect(fieldValue(b, graph, 'backlinkPaths')).toEqual(['notes/a.md']);
  });

  it('resolves a root-level file to folder ""', () => {
    index.upsert(entry('root.md', 'x'));
    const r = index.get('root.md');
    if (!r) throw new Error('fixture missing');
    expect(fieldValue(r, graph, 'folder')).toBe('');
    expect(fieldValue(r, graph, 'basename')).toBe('root');
  });

  it('falls back to a frontmatter dot path for any other field name', () => {
    const a = index.get('notes/a.md');
    if (!a) throw new Error('fixture missing');
    expect(fieldValue(a, graph, 'status')).toBe('Active');
    expect(fieldValue(a, graph, 'owners')).toEqual(['Alice', 'Bob']);
    expect(fieldValue(a, graph, 'nope.nested')).toBeUndefined();
  });
});

describe('evaluateQuery — backlinks/outgoing degree (regression: must be counts, not path arrays)', () => {
  beforeEach(() => {
    // hub-two.md is linked from two different notes; hub-one.md from exactly one. Before the fix,
    // `backlinks`/`outgoing` were sorted path arrays, so gt/sort fell through typedCompare's
    // string-fallback branch and compared e.g. "linker1.md" against the number 1 as strings —
    // always true, and never numerically ordered by degree.
    index.upsert(entry('linker1.md', '[[hub-one]]'));
    index.upsert(entry('linker2.md', '[[hub-two]]'));
    index.upsert(entry('linker3.md', '[[hub-two]]'));
    index.upsert(entry('hub-one.md', 'target one'));
    index.upsert(entry('hub-two.md', 'target two'));
  });

  it('outgoing counts every resolved link; outgoingPaths lists each resolved target once, sorted', () => {
    index.upsert(entry('dup.md', 'x'));
    index.upsert(entry('other/dup.md', 'x'));
    index.addAsset('img/pic.png');
    index.upsert(
      entry(
        'links.md',
        '# H\n[[notes/c]] ![[notes/b]] [[notes/b#Nope]] [[Missing]] [[dup]] ![[pic.png]] [[#H]] [[notes/b]]',
      ),
    );
    const links = index.get('links.md');
    if (!links) throw new Error('fixture missing');
    // resolved: notes/c, the embed of notes/b, notes/b#Nope, pic.png, the self-link #H, notes/b;
    // not: Missing (unresolved), dup (ambiguous)
    expect(fieldValue(links, graph, 'outgoing')).toBe(6);
    expect(fieldValue(links, graph, 'outgoingPaths')).toEqual([
      'img/pic.png',
      'links.md',
      'notes/b.md',
      'notes/c.md',
    ]);
    const lonely = index.get('notes/c.md');
    if (!lonely) throw new Error('fixture missing');
    expect(fieldValue(lonely, graph, 'outgoing')).toBe(0);
    expect(fieldValue(lonely, graph, 'outgoingPaths')).toEqual([]);
  });

  it('fieldValue: backlinks/outgoing are counts; backlinkPaths/outgoingPaths are sorted path arrays', () => {
    const hubOne = index.get('hub-one.md');
    const hubTwo = index.get('hub-two.md');
    const linker1 = index.get('linker1.md');
    if (!hubOne || !hubTwo || !linker1) throw new Error('fixture missing');
    expect(fieldValue(hubOne, graph, 'backlinks')).toBe(1);
    expect(fieldValue(hubTwo, graph, 'backlinks')).toBe(2);
    expect(fieldValue(hubOne, graph, 'backlinkPaths')).toEqual(['linker1.md']);
    expect(fieldValue(hubTwo, graph, 'backlinkPaths')).toEqual(['linker2.md', 'linker3.md']);
    expect(fieldValue(linker1, graph, 'outgoing')).toBe(1);
    expect(fieldValue(linker1, graph, 'outgoingPaths')).toEqual(['hub-one.md']);
  });

  it('sort backlinks desc ranks the 2-backlink note before the 1-backlink note', () => {
    const r = run({
      where: [{ field: 'path', op: 'regex', value: 'hub-.*' }],
      sort: [{ field: 'backlinks', order: 'desc' }],
    });
    expect(r.rows.map((row) => row.path)).toEqual(['hub-two.md', 'hub-one.md']);
  });

  it('where backlinks gt 1 excludes the 1-backlink note', () => {
    const r = run({
      where: [
        { field: 'path', op: 'regex', value: 'hub-.*' },
        { field: 'backlinks', op: 'gt', value: 1 },
      ],
    });
    expect(r.rows.map((row) => row.path)).toEqual(['hub-two.md']);
  });

  it('backlinkPaths contains matches by member path, for membership queries', () => {
    const r = run({ where: [{ field: 'backlinkPaths', op: 'contains', value: 'linker2' }] });
    expect(r.rows.map((row) => row.path)).toEqual(['hub-two.md']);
  });
});

describe('evaluateQuery — where operators by type', () => {
  it('eq: numbers compare numerically', () => {
    expect(paths(run({ where: [{ field: 'priority', op: 'eq', value: 3 }] }))).toEqual([
      'notes/a.md',
    ]);
  });

  it('eq: strings compare case-insensitively', () => {
    expect(paths(run({ where: [{ field: 'status', op: 'eq', value: 'active' }] }))).toEqual([
      'archive/d.md',
      'notes/a.md',
    ]);
  });

  it('eq: ISO date/datetime strings compare chronologically across representations', () => {
    expect(
      paths(run({ where: [{ field: 'due', op: 'eq', value: '2026-01-05T00:00:00.000Z' }] })),
    ).toEqual(['notes/a.md']);
  });

  it('eq: array fields match by membership, case-insensitively', () => {
    expect(paths(run({ where: [{ field: 'owners', op: 'eq', value: 'alice' }] }))).toEqual([
      'notes/a.md',
    ]);
  });

  it('neq: is the negation of eq, including for a missing field', () => {
    expect(paths(run({ where: [{ field: 'priority', op: 'neq', value: 3 }] }))).toEqual([
      'archive/d.md',
      'notes/b.md',
      'notes/c.md',
    ]);
  });

  it('contains: substring on a string field, case-insensitively', () => {
    expect(paths(run({ where: [{ field: 'status', op: 'contains', value: 'CTIV' }] }))).toEqual([
      'archive/d.md',
      'notes/a.md',
      'notes/b.md',
    ]);
  });

  it('contains: matches if any array element contains the substring', () => {
    expect(paths(run({ where: [{ field: 'owners', op: 'contains', value: 'aro' }] }))).toEqual([
      'notes/b.md',
    ]);
  });

  it('startsWith: case-insensitive prefix on a string field', () => {
    expect(paths(run({ where: [{ field: 'status', op: 'startsWith', value: 'IN' }] }))).toEqual([
      'notes/b.md',
    ]);
  });

  it('contains: an array value matches when any needle matches (scalar field)', () => {
    expect(
      paths(run({ where: [{ field: 'status', op: 'contains', value: ['zzz', 'ctiv'] }] })),
    ).toEqual(['archive/d.md', 'notes/a.md', 'notes/b.md']);
  });

  it('contains: an array value against an array field — any needle, any element', () => {
    expect(
      paths(run({ where: [{ field: 'owners', op: 'contains', value: ['zzz', 'aro'] }] })),
    ).toEqual(['notes/b.md']);
  });

  it('startsWith: an array value matches when any needle matches', () => {
    expect(
      paths(run({ where: [{ field: 'status', op: 'startsWith', value: ['zzz', 'IN'] }] })),
    ).toEqual(['notes/b.md']);
  });

  it('contains/startsWith: an empty array value throws INVALID_INPUT', () => {
    expect(() => run({ where: [{ field: 'status', op: 'contains', value: [] }] })).toThrow(
      VaultError,
    );
    expect(() => run({ where: [{ field: 'status', op: 'startsWith', value: [] }] })).toThrow(
      VaultError,
    );
  });

  it('contains: more than 50 needles throws INVALID_INPUT', () => {
    const needles = Array.from({ length: 51 }, (_, i) => `n${i}`);
    try {
      run({ where: [{ field: 'status', op: 'contains', value: needles }] });
      expect.unreachable('expected evaluateQuery to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(VaultError);
      expect((error as VaultError).code).toBe('INVALID_INPUT');
    }
  });

  it('contains: validates the needle array up front, even when no entry would be scanned', () => {
    index.remove('notes/a.md');
    index.remove('notes/b.md');
    index.remove('notes/c.md');
    index.remove('archive/d.md');
    expect(() => run({ where: [{ field: 'status', op: 'contains', value: [] }] })).toThrow();
  });

  it('exists: true (default) requires the field to be present', () => {
    expect(paths(run({ where: [{ field: 'status', op: 'exists' }] }))).toEqual([
      'archive/d.md',
      'notes/a.md',
      'notes/b.md',
    ]);
  });

  it('exists: value:false requires the field to be absent', () => {
    expect(paths(run({ where: [{ field: 'status', op: 'exists', value: false }] }))).toEqual([
      'notes/c.md',
    ]);
  });

  it('nonEmpty: true only when the field is present and not null, "" or []', () => {
    index.upsert(entry('empty/a.md', '---\nrefs: []\n---\nx'));
    index.upsert(entry('empty/b.md', '---\nnote: ""\n---\nx'));
    index.upsert(entry('empty/c.md', '---\nnote: null\n---\nx'));
    index.upsert(entry('empty/d.md', '---\nnote: hi\nrefs: [x]\n---\nx'));
    expect(paths(run({ pathPrefix: 'empty', where: [{ field: 'note', op: 'nonEmpty' }] }))).toEqual(
      ['empty/d.md'],
    );
    expect(paths(run({ pathPrefix: 'empty', where: [{ field: 'refs', op: 'nonEmpty' }] }))).toEqual(
      ['empty/d.md'],
    );
  });

  it('nonEmpty: false when the field is missing entirely, like exists:false', () => {
    expect(paths(run({ where: [{ field: 'nope', op: 'nonEmpty' }] }))).toEqual([]);
  });

  it('gt/gte/lt/lte: numeric ordering', () => {
    expect(paths(run({ where: [{ field: 'priority', op: 'gt', value: 2 }] }))).toEqual([
      'notes/a.md',
      'notes/b.md',
    ]);
    expect(paths(run({ where: [{ field: 'priority', op: 'lte', value: 1 }] }))).toEqual([
      'archive/d.md',
    ]);
  });

  it('gt/lt: chronological ordering on ISO date strings; a missing field never matches', () => {
    expect(paths(run({ where: [{ field: 'due', op: 'gt', value: '2026-01-10' }] }))).toEqual([
      'notes/b.md',
    ]);
  });

  it('gt: falls back to case-insensitive string ordering for non-numeric, non-date strings', () => {
    expect(paths(run({ where: [{ field: 'status', op: 'gt', value: 'active' }] }))).toEqual([
      'notes/b.md',
    ]);
  });

  it('in: value must be an array; membership is case-insensitive', () => {
    expect(
      paths(run({ where: [{ field: 'status', op: 'in', value: ['active', 'archived'] }] })),
    ).toEqual(['archive/d.md', 'notes/a.md']);
  });

  it('in: throws INVALID_INPUT when value is not an array', () => {
    expect(() => run({ where: [{ field: 'status', op: 'in', value: 'active' }] })).toThrow(
      VaultError,
    );
  });

  it('regex: case-insensitive full match over String(field)', () => {
    expect(paths(run({ where: [{ field: 'path', op: 'regex', value: 'notes/.*' }] }))).toEqual([
      'notes/a.md',
      'notes/b.md',
      'notes/c.md',
    ]);
    expect(paths(run({ where: [{ field: 'status', op: 'regex', value: 'active' }] }))).toEqual([
      'archive/d.md',
      'notes/a.md',
    ]);
    // Anchored at both ends: a substring of the value is not a match.
    expect(paths(run({ where: [{ field: 'status', op: 'regex', value: 'activ' }] }))).toEqual([]);
    // ...and '^'/'$' are rejected rather than silently re-anchoring.
    expect(() => run({ where: [{ field: 'path', op: 'regex', value: '^notes/' }] })).toThrow(
      VaultError,
    );
  });

  it('regex: a catastrophic-backtracking pattern stays linear-time', () => {
    const started = performance.now();
    expect(paths(run({ where: [{ field: 'path', op: 'regex', value: '(a+)+' }] }))).toEqual([]);
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('regex: rejects patterns over 200 characters with INVALID_INPUT', () => {
    const pattern = `a${'b'.repeat(200)}`;
    try {
      run({ where: [{ field: 'status', op: 'regex', value: pattern }] });
      expect.unreachable('expected evaluateQuery to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(VaultError);
      expect((error as VaultError).code).toBe('INVALID_INPUT');
    }
  });

  it('regex: rejects a backreference with INVALID_INPUT', () => {
    try {
      run({ where: [{ field: 'status', op: 'regex', value: '(a)\\1' }] });
      expect.unreachable('expected evaluateQuery to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(VaultError);
      expect((error as VaultError).code).toBe('INVALID_INPUT');
    }
  });

  it('regex: validates up front, even when no entry would be scanned', () => {
    index.remove('notes/a.md');
    index.remove('notes/b.md');
    index.remove('notes/c.md');
    index.remove('archive/d.md');
    expect(() => run({ where: [{ field: 'status', op: 'regex', value: '(a)\\1' }] })).toThrow();
  });
});

describe('evaluateQuery — pathPrefix', () => {
  it('restricts matches to paths under prefix/', () => {
    expect(paths(run({ pathPrefix: 'notes' }))).toEqual(['notes/a.md', 'notes/b.md', 'notes/c.md']);
  });
});

describe('evaluateQuery — tag filters (case-insensitive, nested-aware)', () => {
  it('any: matches a parent filter against a nested child tag', () => {
    expect(paths(run({ tags: { any: ['PROJ'] } }))).toEqual(['notes/a.md', 'notes/b.md']);
  });

  it('all: requires every filter tag to match', () => {
    expect(paths(run({ tags: { all: ['proj', 'nope'] } }))).toEqual([]);
    expect(paths(run({ tags: { all: ['proj'] } }))).toEqual(['notes/a.md', 'notes/b.md']);
  });

  it('none: excludes notes matching any listed tag', () => {
    expect(paths(run({ tags: { none: ['proj'] } }))).toEqual(['archive/d.md', 'notes/c.md']);
  });
});

describe('evaluateQuery — select', () => {
  it('limits returned fields to path plus the selected ones', () => {
    const r = run({
      where: [{ field: 'status', op: 'eq', value: 'active' }],
      select: ['priority'],
    });
    const row = r.rows.find((x) => x.path === 'notes/a.md');
    expect(row).toEqual({ path: 'notes/a.md', priority: 3 });
  });

  it('returns just path when select is omitted', () => {
    const r = run({ where: [{ field: 'status', op: 'eq', value: 'active' }] });
    for (const row of r.rows) expect(Object.keys(row)).toEqual(['path']);
  });
});

describe('evaluateQuery — sort', () => {
  it('sorts by multiple keys, missing values first, ties broken by the next key', () => {
    const r = run({
      sort: [
        { field: 'status', order: 'asc' },
        { field: 'priority', order: 'desc' },
      ],
    });
    // notes/c.md has no status (sorts first regardless of direction); 'Active' < 'inactive'
    // case-insensitively, and the two 'Active' notes break the tie by priority desc (3 before 1).
    expect(r.rows.map((row) => row.path)).toEqual([
      'notes/c.md',
      'notes/a.md',
      'archive/d.md',
      'notes/b.md',
    ]);
  });
});

describe('evaluateQuery — limit/truncated/total', () => {
  it('caps rows at limit while total reflects every match', () => {
    const r = run({ limit: 2 });
    expect(r.total).toBe(4);
    expect(r.rows).toHaveLength(2);
    expect(r.truncated).toBe(true);
  });

  it('defaults limit to 100 and reports truncated:false when under it', () => {
    const r = run({});
    expect(r.total).toBe(4);
    expect(r.rows).toHaveLength(4);
    expect(r.truncated).toBe(false);
  });

  it('clamps a limit above MAX_QUERY_ROWS instead of throwing', () => {
    const r = run({ limit: 100_000 });
    expect(r.rows.length).toBeLessThanOrEqual(500);
    expect(r.truncated).toBe(false); // only 4 fixture entries, well under the cap
  });
});

describe('evaluateQuery — format: columns', () => {
  it('carries the same content as rows, as columns + values, with rows empty', () => {
    const rows = run({
      where: [{ field: 'status', op: 'exists' }],
      select: ['status', 'priority'],
    });
    const cols = run({
      where: [{ field: 'status', op: 'exists' }],
      select: ['status', 'priority'],
      format: 'columns',
    });
    expect(cols.rows).toEqual([]);
    expect(cols.columns).toEqual(['path', 'status', 'priority']);
    expect(cols.total).toBe(rows.total);
    expect(cols.truncated).toBe(rows.truncated);
    const byPath = new Map(rows.rows.map((r) => [r.path, r]));
    for (const value of cols.values ?? []) {
      const [path, status, priority] = value as [string, unknown, unknown];
      const row = byPath.get(path);
      expect(row).toBeDefined();
      expect(status).toEqual(row?.status);
      expect(priority).toEqual(row?.priority);
    }
    expect(cols.values).toHaveLength(rows.rows.length);
  });

  it('defaults to path-only columns when select is omitted', () => {
    const cols = run({ format: 'columns' });
    expect(cols.columns).toEqual(['path']);
    expect((cols.values ?? []).every((v) => v.length === 1)).toBe(true);
  });

  it('never repeats "path" in columns even if select lists it', () => {
    const cols = run({ select: ['path', 'status'], format: 'columns' });
    expect(cols.columns).toEqual(['path', 'status']);
  });
});

describe('evaluateQuery — MAX_QUERY_RESULT_CHARS budget', () => {
  function seedWide(n: number): void {
    const filler = 'x'.repeat(400);
    for (let i = 0; i < n; i += 1) {
      index.upsert(
        entry(
          `wide/n${String(i).padStart(4, '0')}.md`,
          `---\nblurb: "${filler}"\nrefs: [r1, r2]\n---\nbody`,
        ),
      );
    }
  }

  it('leaves a small result untouched: no hint, truncated: false', () => {
    const r = run({ pathPrefix: 'notes' });
    expect(r.truncated).toBe(false);
    expect(r.hint).toBeUndefined();
  });

  it('cuts a big row payload at the character budget and explains why', () => {
    seedWide(400);
    const r = run({ pathPrefix: 'wide', select: ['blurb'], limit: 400 });
    expect(r.total).toBe(400);
    expect(r.rows.length).toBeGreaterThan(0);
    expect(r.rows.length).toBeLessThan(400);
    expect(r.truncated).toBe(true);
    expect(r.hint).toMatch(new RegExp(`of the 400 rows asked for.*${MAX_QUERY_RESULT_CHARS}`));
    expect(JSON.stringify(r.rows).length).toBeLessThanOrEqual(MAX_QUERY_RESULT_CHARS);
  });

  it('cuts the "columns" format at the same budget, over the values payload', () => {
    seedWide(400);
    const r = run({ pathPrefix: 'wide', select: ['blurb'], limit: 400, format: 'columns' });
    expect(r.truncated).toBe(true);
    expect(r.values?.length).toBeGreaterThan(0);
    expect(r.values?.length).toBeLessThan(400);
    expect(JSON.stringify(r.values).length).toBeLessThanOrEqual(MAX_QUERY_RESULT_CHARS);
  });

  it('does not affect countOnly, which never builds rows', () => {
    seedWide(400);
    const r = run({ pathPrefix: 'wide', countOnly: true });
    expect(r.total).toBe(400);
    expect(r.truncated).toBe(false);
    expect(r.hint).toBeUndefined();
  });

  it('joins the budget hint and the overlapping-groups hint with a space when both apply', () => {
    seedWide(400);
    const r = run({ pathPrefix: 'wide', select: ['blurb'], limit: 400, groupBy: 'refs' });
    expect(r.hint).toContain(String(MAX_QUERY_RESULT_CHARS));
    expect(r.hint).toContain('more than "total"');
  });
});

describe('evaluateQuery — contains/startsWith on what is not there', () => {
  it('a missing field contains nothing, not the text "undefined"', () => {
    expect(run({ where: [{ field: 'no_such_field', op: 'contains', value: 'und' }] }).total).toBe(
      0,
    );
    expect(run({ where: [{ field: 'no_such_field', op: 'startsWith', value: 'u' }] }).total).toBe(
      0,
    );
  });

  it('a missing field equals nothing and matches no pattern', () => {
    expect(run({ where: [{ field: 'no_such_field', op: 'eq', value: 'undefined' }] }).total).toBe(
      0,
    );
    expect(run({ where: [{ field: 'no_such_field', op: 'in', value: ['undefined'] }] }).total).toBe(
      0,
    );
    expect(run({ where: [{ field: 'no_such_field', op: 'regex', value: 'undef.*' }] }).total).toBe(
      0,
    );
    // "neq" stays the complement: a note without the field is not equal to anything
    expect(run({ where: [{ field: 'no_such_field', op: 'neq', value: 'x' }] }).total).toBe(4);
  });

  it('a null field equals null, not the text "null"', () => {
    index.upsert(entry('nulls/n.md', '---\nstart: null\nname: "null"\n---\nbody'));
    expect(
      run({ pathPrefix: 'nulls', where: [{ field: 'start', op: 'eq', value: 'null' }] }).total,
    ).toBe(0);
    expect(
      run({ pathPrefix: 'nulls', where: [{ field: 'start', op: 'eq', value: null }] }).total,
    ).toBe(1);
    expect(
      run({ pathPrefix: 'nulls', where: [{ field: 'start', op: 'in', value: [null] }] }).total,
    ).toBe(1);
    expect(
      run({ pathPrefix: 'nulls', where: [{ field: 'name', op: 'eq', value: 'null' }] }).total,
    ).toBe(1);
  });

  it('an empty scalar needle is refused too, with the operators that test presence named', () => {
    expect(() => run({ where: [{ field: 'owners', op: 'contains', value: '' }] })).toThrow(
      /nonEmpty/,
    );
  });

  it('an empty needle in a list is refused: it would match every note', () => {
    expect(() =>
      run({ where: [{ field: 'owners', op: 'contains', value: ['Alice', ''] }] }),
    ).toThrow(/empty/);
  });
});

describe('evaluateQuery — the row-truncation hint (B1)', () => {
  it('warns that a sum/count over "rows" is incomplete and names sum/countOnly+groupBy', () => {
    const filler = 'x'.repeat(400);
    for (let i = 0; i < 400; i += 1) {
      index.upsert(
        entry(`hintwide/n${String(i).padStart(4, '0')}.md`, `---\nblurb: "${filler}"\n---\nbody`),
      );
    }
    const r = run({ pathPrefix: 'hintwide', select: ['blurb'], limit: 400 });
    expect(r.truncated).toBe(true);
    // The existing "N of the M rows asked for" / budget-size wording is preserved...
    expect(r.hint).toMatch(new RegExp(`of the 400 rows asked for.*${MAX_QUERY_RESULT_CHARS}`));
    // ...and now also explains that adding up "rows" is incomplete, naming the way out.
    expect(r.hint).toMatch(/incomplete/);
    expect(r.hint).toContain('countOnly');
    expect(r.hint).toContain('groupBy');
    expect(r.hint).toContain('sum');
  });
});

describe('evaluateQuery — sum (B2)', () => {
  it('totals are exact over every match, not only the rows that fit the budget', () => {
    const filler = 'x'.repeat(400);
    let expected = 0;
    for (let i = 0; i < 300; i += 1) {
      expected += i;
      index.upsert(
        entry(
          `sumwide/n${String(i).padStart(4, '0')}.md`,
          `---\nblurb: "${filler}"\namount: ${i}\n---\nbody`,
        ),
      );
    }
    const r = run({ pathPrefix: 'sumwide', select: ['blurb'], limit: 300, sum: ['amount'] });
    expect(r.rows.length).toBeLessThan(300);
    expect(r.truncated).toBe(true);
    expect(r.sums?.amount).toBe(expected);
    expect(r.sumCounted?.amount).toBe(300);
  });

  it('a numeric string is not summed; a field that is never numeric yields 0', () => {
    index.upsert(entry('sumstr/a.md', '---\namount: "12"\n---\nx'));
    index.upsert(entry('sumstr/b.md', '---\namount: 5\n---\nx'));
    const r = run({ pathPrefix: 'sumstr', sum: ['amount', 'nope'] });
    expect(r.sums?.amount).toBe(5);
    expect(r.sumCounted?.amount).toBe(1);
    expect(r.sums?.nope).toBe(0);
    expect(r.sumCounted?.nope).toBe(0);
  });

  it('a boolean does not count as a number', () => {
    index.upsert(entry('sumbool/a.md', '---\nflag: true\n---\nx'));
    const r = run({ pathPrefix: 'sumbool', sum: ['flag'] });
    expect(r.sums?.flag).toBe(0);
    expect(r.sumCounted?.flag).toBe(0);
  });

  it('works with countOnly: sums are still exact even though no rows are built', () => {
    index.upsert(entry('sumco/a.md', '---\namount: 4\n---\nx'));
    index.upsert(entry('sumco/b.md', '---\namount: 6\n---\nx'));
    const r = run({ pathPrefix: 'sumco', sum: ['amount'], countOnly: true });
    expect(r.rows).toEqual([]);
    expect(r.sums?.amount).toBe(10);
    expect(r.sumCounted?.amount).toBe(2);
  });

  it('with groupBy, every group also carries its own sums, over only its own matches', () => {
    index.upsert(entry('sumgrp/a.md', '---\ncat: x\namount: 3\n---\n'));
    index.upsert(entry('sumgrp/b.md', '---\ncat: x\namount: 7\n---\n'));
    index.upsert(entry('sumgrp/c.md', '---\ncat: y\namount: 100\n---\n'));
    const r = run({ pathPrefix: 'sumgrp', groupBy: 'cat', sum: ['amount'] });
    const byKey = new Map((r.groups ?? []).map((g) => [g.key, g]));
    expect(byKey.get('x')?.sums?.amount).toBe(10);
    expect(byKey.get('x')?.sumCounted?.amount).toBe(2);
    expect(byKey.get('y')?.sums?.amount).toBe(100);
    expect(byKey.get('y')?.sumCounted?.amount).toBe(1);
    expect(r.sums?.amount).toBe(110); // the top-level total is over ALL matches
  });

  it('stays within budget with 10 sum fields and groupBy over 2,000 keys', () => {
    for (let i = 0; i < 2_000; i += 1) {
      index.upsert(entry(`sumbig/n${i}.md`, `---\nbucket: b${i}\namount: ${i}\n---\nx`));
    }
    const sumFields = Array.from({ length: 10 }, (_, i) => `field${i}`);
    const r = run({ pathPrefix: 'sumbig', groupBy: 'bucket', sum: sumFields });
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(MAX_QUERY_RESULT_CHARS);
    expect(r.sums).toBeDefined();
  });
});

describe('evaluateQuery — groupPrefix (B3)', () => {
  beforeEach(() => {
    index.upsert(entry('gp/a.md', '---\ncat: topic/a\n---\nx'));
    index.upsert(entry('gp/b.md', '---\ncat: topic/b\n---\nx'));
    index.upsert(entry('gp/c.md', '---\ncat: other\n---\nx'));
  });

  it('keeps only group keys that start with it; total is unaffected', () => {
    const r = run({ pathPrefix: 'gp', groupBy: 'cat', groupPrefix: 'topic/' });
    expect((r.groups ?? []).map((g) => g.key).sort()).toEqual(['topic/a', 'topic/b']);
    expect(r.total).toBe(3);
  });

  it('is refused without groupBy, with INVALID_INPUT', () => {
    expect(() => run({ pathPrefix: 'gp', groupPrefix: 'topic/' })).toThrow(VaultError);
    try {
      run({ pathPrefix: 'gp', groupPrefix: 'topic/' });
      expect.unreachable('expected evaluateQuery to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(VaultError);
      expect((error as VaultError).code).toBe('INVALID_INPUT');
    }
  });
});

describe('evaluateQuery — groups budget', () => {
  it('bounds the groups themselves: thousands of keys keep the largest groups and say so', () => {
    for (let i = 0; i < 4000; i += 1) {
      const bucket = i < 30 ? 'common' : `a-rather-long-and-unique-bucket-name-number-${i}`;
      index.upsert(entry(`many/n${i}.md`, `---\nbucket: ${bucket}\n---\nbody`));
    }
    const counted = run({ pathPrefix: 'many', groupBy: 'bucket', countOnly: true });
    expect(JSON.stringify(counted.groups).length).toBeLessThanOrEqual(MAX_QUERY_RESULT_CHARS);
    expect(counted.groups?.find((g) => g.key === 'common')?.count).toBe(30);
    expect(counted.hint).toMatch(/\d+ of 3971 groups shown/);
    expect(counted.total).toBe(4000);
  });

  it('the whole result, wrapper and hints included, stays within what a client accepts', async () => {
    const { CLIENT_SAFE_RESULT_CHARS } = await import('../../src/storage/limits.ts');
    const filler = 'x'.repeat(300);
    for (let i = 0; i < 450; i += 1) {
      index.upsert(
        entry(`whole/n${i}.md`, `---\nblurb: "${filler}"\nkinds: [k${i}, shared]\n---\nbody`),
      );
    }
    for (const format of ['rows', 'columns'] as const) {
      const r = run({
        pathPrefix: 'whole',
        select: ['blurb'],
        limit: 450,
        groupBy: 'kinds',
        format,
      });
      expect(r.hint).toBeDefined(); // budget hint + groups hint + overlapping-groups hint
      expect(JSON.stringify(r).length).toBeLessThanOrEqual(CLIENT_SAFE_RESULT_CHARS);
    }
  });

  it('fifty long column names are paid for out of the same budget', async () => {
    const { CLIENT_SAFE_RESULT_CHARS } = await import('../../src/storage/limits.ts');
    const names = Array.from(
      { length: 50 },
      (_, i) => `a_rather_long_property_name_number_${i}_${'x'.repeat(150)}`,
    );
    for (let i = 0; i < 300; i += 1) {
      const fm = names
        .slice(0, 10)
        .map((n) => `${n}: v${i}`)
        .join('\n');
      index.upsert(entry(`cols/n${i}.md`, `---\n${fm}\n---\nbody`));
    }
    for (const format of ['rows', 'columns'] as const) {
      const r = run({ pathPrefix: 'cols', select: names, limit: 300, format });
      expect(JSON.stringify(r).length).toBeLessThanOrEqual(CLIENT_SAFE_RESULT_CHARS);
      expect(r.truncated).toBe(true);
    }
  });

  it('rows and groups share one budget', () => {
    const filler = 'x'.repeat(300);
    for (let i = 0; i < 450; i += 1) {
      index.upsert(entry(`both/n${i}.md`, `---\nblurb: "${filler}"\nbucket: b${i}\n---\nbody`));
    }
    const r = run({ pathPrefix: 'both', select: ['blurb'], limit: 450, groupBy: 'bucket' });
    const size = JSON.stringify(r.rows).length + JSON.stringify(r.groups).length;
    expect(size).toBeLessThanOrEqual(MAX_QUERY_RESULT_CHARS);
    expect(r.truncated).toBe(true);
  });

  it('the row hint counts against what was asked for, not against every match', () => {
    const filler = 'x'.repeat(2000);
    for (let i = 0; i < 300; i += 1) {
      index.upsert(entry(`asked/n${i}.md`, `---\nblurb: "${filler}"\n---\nbody`));
    }
    const r = run({ pathPrefix: 'asked', select: ['blurb'], limit: 100 });
    expect(r.total).toBe(300);
    expect(r.hint).toMatch(/of the 100 rows asked for/);
    expect(r.hint).not.toContain('lower limit');
  });

  it('drops the example paths, never the counts, when hundreds of groups outgrow the budget', () => {
    const long = 'a-rather-long-folder-name-for-a-note/'.repeat(3);
    for (let g = 0; g < 120; g += 1) {
      for (let i = 0; i < 12; i += 1) {
        index.upsert(entry(`${long}g${g}-n${i}.md`, `---\nbucket: b${g}\n---\nbody`));
      }
    }
    const r = run({ pathPrefix: long.slice(0, -1).split('/')[0], groupBy: 'bucket', limit: 1 });
    expect(r.groups).toHaveLength(120);
    expect(r.groups?.every((g) => g.count === 12 && g.paths.length === 0)).toBe(true);
    expect(r.hint).toContain('Example paths were left out');
  });

  it('keeps example paths on an ordinary grouping', () => {
    const r = run({ groupBy: 'owners' });
    expect(r.groups?.some((g) => g.paths.length > 0)).toBe(true);
    expect(r.hint ?? '').not.toContain('Example paths');
  });
});

describe('evaluateQuery — groupBy', () => {
  it('groups by scalar and array values, with "(none)" for a missing field; rows are still returned', () => {
    const r = run({ groupBy: 'owners' });
    expect(r.rows).toHaveLength(4); // groupBy does not filter or replace rows
    const byKey = new Map((r.groups ?? []).map((g) => [g.key, g]));
    expect(byKey.get('Alice')).toMatchObject({ count: 1, paths: ['notes/a.md'] });
    expect(byKey.get('Bob')).toMatchObject({ count: 1, paths: ['notes/a.md'] });
    expect(byKey.get('Carol')).toMatchObject({ count: 1, paths: ['notes/b.md'] });
    const none = byKey.get('(none)');
    expect(none?.count).toBe(2);
    expect(new Set(none?.paths)).toEqual(new Set(['notes/c.md', 'archive/d.md']));
  });

  it('groups an empty-array field (e.g. an untagged note\'s tags) under "(none)", not ""', () => {
    // notes/c.md and archive/d.md have entry.tags === [] (no frontmatter/inline tags); before the
    // fix, an empty array skipped the "(none)" branch and String([]) produced a "" key instead.
    const r = run({ groupBy: 'tags' });
    const byKey = new Map((r.groups ?? []).map((g) => [g.key, g]));
    expect(byKey.has('')).toBe(false);
    const none = byKey.get('(none)');
    expect(none?.count).toBe(2);
    expect(new Set(none?.paths)).toEqual(new Set(['notes/c.md', 'archive/d.md']));
  });

  it('caps example paths per group at 20 even when many more notes share the value', () => {
    for (let i = 0; i < 25; i += 1) {
      index.upsert(entry(`bucket/n${i}.md`, '---\nbucket: same\n---\nx'));
    }
    const r = run({ pathPrefix: 'bucket', groupBy: 'bucket' });
    expect(r.groups).toHaveLength(1);
    expect(r.groups?.[0]?.key).toBe('same');
    expect(r.groups?.[0]?.count).toBe(25);
    expect(r.groups?.[0]?.paths).toHaveLength(20);
  });
});

describe('a field name that every object inherits', () => {
  it('matches no note: only what the frontmatter itself holds is a field', () => {
    for (const field of ['constructor', 'toString', '__proto__', 'status.constructor']) {
      expect(run({ where: [{ field, op: 'exists' }] }).total, field).toBe(0);
      expect(run({ where: [{ field, op: 'nonEmpty' }] }).total, field).toBe(0);
    }
    expect(index.query({ field: 'constructor', exists: true })).toEqual([]);
    expect(index.query({ field: 'status', exists: true }).length).toBeGreaterThan(0);
  });
});

describe('evaluateQuery — link-aware equality (a wikilink value matches its plain name and full target)', () => {
  beforeEach(() => {
    index.upsert(entry('links/plain-bracket.md', '---\nowner: "[[Alpha Person]]"\n---\nx'));
    index.upsert(entry('links/full-target.md', '---\nowner: "[[people/Alpha Person]]"\n---\nx'));
    index.upsert(entry('links/alias.md', '---\nowner: "[[Alpha Person|Alpha]]"\n---\nx'));
    index.upsert(entry('links/heading.md', '---\nowner: "[[Alpha Person#Bio]]"\n---\nx'));
    index.upsert(entry('links/other.md', '---\nowner: "[[Beta Person]]"\n---\nx'));
    index.upsert(
      entry('links/mid-brackets.md', '---\nowner: "notes [[Alpha Person]] here"\n---\nx'),
    );
    index.upsert(
      entry('links/list.md', '---\nowners:\n  - "[[Alpha Person]]"\n  - "[[Beta Person]]"\n---\nx'),
    );
  });

  it('eq: the plain name matches every wikilink form pointing at it', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owner', op: 'eq', value: 'Alpha Person' }],
    });
    expect(paths(r)).toEqual([
      'links/alias.md',
      'links/full-target.md',
      'links/heading.md',
      'links/plain-bracket.md',
    ]);
  });

  it('eq: the full target (folder + name) matches too', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owner', op: 'eq', value: 'people/Alpha Person' }],
    });
    // A link without a folder may well point at people/Alpha Person (that is how short links
    // resolve), so it matches; only a link into ANOTHER folder is a different note.
    expect(paths(r)).toContain('links/full-target.md');
    expect(paths(r).length).toBeGreaterThan(1);
  });

  it('eq: the exact bracketed string still matches as before', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owner', op: 'eq', value: '[[Alpha Person]]' }],
    });
    expect(paths(r)).toContain('links/plain-bracket.md');
  });

  it('eq: a different name does not match', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owner', op: 'eq', value: 'Beta Person' }],
    });
    expect(paths(r)).toEqual(['links/other.md']);
  });

  it('eq: brackets only in the middle of a value are not a link', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owner', op: 'eq', value: 'Alpha Person' }],
    });
    expect(paths(r)).not.toContain('links/mid-brackets.md');
  });

  it('in: matches a plain name against any wikilink form in a list of candidates', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owner', op: 'in', value: ['Alpha Person'] }],
    });
    expect(paths(r)).toEqual(
      expect.arrayContaining([
        'links/alias.md',
        'links/full-target.md',
        'links/heading.md',
        'links/plain-bracket.md',
      ]),
    );
  });

  it('list fields: a wikilink element matches the plain name', () => {
    const r = run({
      pathPrefix: 'links',
      where: [{ field: 'owners', op: 'eq', value: 'Beta Person' }],
    });
    expect(paths(r)).toEqual(['links/list.md']);
  });
});

describe('review of sum and link-aware equality', () => {
  it('a name listed twice in "sum" is summed once', () => {
    index.upsert(entry('dup/a.md', '---\nn: 1\n---\nx'));
    index.upsert(entry('dup/b.md', '---\nn: 2\n---\nx'));
    const r = run({ pathPrefix: 'dup', sum: ['n', 'n'] });
    expect(r.sums?.n).toBe(3);
    expect(r.sumCounted?.n).toBe(2);
  });

  it('a total too large for a number is left out and said, never emitted as Infinity', () => {
    index.upsert(entry('big/a.md', '---\nbig: 1e308\nok: 1\n---\nx'));
    index.upsert(entry('big/b.md', '---\nbig: 1e308\nok: 2\n---\nx'));
    const r = run({ pathPrefix: 'big', sum: ['big', 'ok'], groupBy: 'ok', countOnly: true });
    expect(r.sums).toEqual({ ok: 3 });
    expect(r.sumCounted).toEqual({ big: 2, ok: 2 });
    expect(r.hint).toMatch(/overflowed/);
    expect(JSON.stringify(r)).not.toContain('null');
    for (const g of r.groups ?? [])
      expect(Number.isFinite((g as { sums: { big?: number } }).sums.big ?? 0)).toBe(true);
  });

  it('two links to the same name in different folders are different', () => {
    index.upsert(entry('lk/a.md', '---\nowner: "[[other/Alpha Person]]"\n---\nx'));
    const hit = (value: unknown) =>
      run({ pathPrefix: 'lk', where: [{ field: 'owner', op: 'eq', value }] }).total;
    expect(hit('[[people/Alpha Person]]')).toBe(0);
    expect(hit('people/Alpha Person')).toBe(0);
    expect(hit('[[other/Alpha Person]]')).toBe(1);
    expect(hit('other/Alpha Person')).toBe(1);
    expect(hit('Alpha Person')).toBe(1);
    expect(hit('[[Alpha Person]]')).toBe(1);
  });

  it('a link written with .md equals the name, and a numeric name equals the number', () => {
    index.upsert(
      entry('lk2/a.md', '---\nowner: "[[people/Alpha Person.md]]"\nyear: "[[2024]]"\n---\nx'),
    );
    const hit = (field: string, value: unknown) =>
      run({ pathPrefix: 'lk2', where: [{ field, op: 'eq', value }] }).total;
    expect(hit('owner', 'Alpha Person')).toBe(1);
    expect(hit('year', 2024)).toBe(1);
    expect(
      run({ pathPrefix: 'lk2', where: [{ field: 'year', op: 'in', value: [2023, 2024] }] }).total,
    ).toBe(1);
  });

  it('"in" with fifty values over many notes stays fast', () => {
    for (let i = 0; i < 20_000; i += 1)
      index.upsert(entry(`perf/n${i}.md`, `---\nowner: "[[people/Person ${i}]]"\n---\nx`));
    const value = Array.from({ length: 50 }, (_, i) => `Nobody ${i}`);
    const started = performance.now();
    expect(
      run({ pathPrefix: 'perf', where: [{ field: 'owner', op: 'in', value }], countOnly: true })
        .total,
    ).toBe(0);
    // measured ~30 ms after precomputing the query side once; ~150 ms before. One second tells
    // a per-comparison regex apart from a precomputed key on any machine.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('second review of sum', () => {
  it('says so when only a group total overflowed, and never calls a finite total too large', () => {
    index.upsert(entry('ov/a.md', '---\ng: alpha\nv: 1e308\n---\nx'));
    index.upsert(entry('ov/b.md', '---\ng: beta\nv: -1e308\n---\nx'));
    index.upsert(entry('ov/c.md', '---\ng: alpha\nv: 1e308\n---\nx'));
    index.upsert(entry('ov/d.md', '---\ng: beta\nv: -1e308\n---\nx'));
    const r = run({ pathPrefix: 'ov', sum: ['v'], groupBy: 'g', countOnly: true });
    expect(r.sums).toEqual({ v: 0 });
    expect(r.hint).toMatch(/overflowed/);
    expect(r.hint).toMatch(/group/);
  });

  it('adds [1e308, 1e308, -1e308] up to the finite total it has', () => {
    index.upsert(entry('ord/a.md', '---\nw: 1e308\n---\nx'));
    index.upsert(entry('ord/b.md', '---\nw: 1e308\n---\nx'));
    index.upsert(entry('ord/c.md', '---\nw: -1e308\n---\nx'));
    const r = run({ pathPrefix: 'ord', sum: ['w'], countOnly: true });
    expect(r.sums?.w).toBe(1e308);
    expect(r.hint).toBeUndefined();
  });
});

describe('third review of sum', () => {
  it('a total that plain addition can hold is exactly what plain addition gives, subnormals too', () => {
    for (const [i, v] of ['5e-324', '5e-324', '5e-324'].entries()) {
      index.upsert(entry(`tiny/n${i}.md`, `---\nv: ${v}\n---\nx`));
    }
    expect(run({ pathPrefix: 'tiny', sum: ['v'], countOnly: true }).sums?.v).toBe(
      5e-324 + 5e-324 + 5e-324,
    );
  });

  it('says where each field overflowed, not one place for all', () => {
    // x: two groups of 1e308 each (finite per group, the total overflows)
    // y: one group holds 1e308 twice (overflows there), the other -1e308 twice: the total is 0
    index.upsert(entry('two/a.md', '---\ng: alpha\nx: 1e308\ny: 1e308\n---\nx'));
    index.upsert(entry('two/b.md', '---\ng: alpha\ny: 1e308\n---\nx'));
    index.upsert(entry('two/c.md', '---\ng: beta\nx: 1e308\ny: -1e308\n---\nx'));
    index.upsert(entry('two/d.md', '---\ng: beta\ny: -1e308\n---\nx'));
    const r = run({ pathPrefix: 'two', sum: ['x', 'y'], groupBy: 'g', countOnly: true });
    expect(r.sums).toEqual({ y: 0 });
    expect(r.hint).toMatch(/"x"[^.]*left out of "sums"\./);
    expect(r.hint).toMatch(/"y"[^.]*of a group/);
    expect(r.hint).not.toMatch(/"x", "y"/);
  });
});

describe('fourth review of sum', () => {
  it('a finite total is found even when the running total passes twice the largest number', () => {
    for (const [i, v] of ['1.7e308', '1.7e308', '1.7e308', '-1.7e308', '-1.7e308'].entries()) {
      index.upsert(entry(`huge/n${i}.md`, `---\ng: alpha\nv: ${v}\n---\nx`));
    }
    const r = run({ pathPrefix: 'huge', sum: ['v'], groupBy: 'g', countOnly: true });
    expect(r.hint).toBeUndefined();
    expect(r.sums?.v).toBeCloseTo(1.7e308, -294);
    const first = (r.groups ?? [])[0] as { sums?: { v?: number } } | undefined;
    expect(first?.sums?.v).toBeCloseTo(1.7e308, -294);
  });
});

describe('fifth review of sum', () => {
  it('keeps the small addends when the large ones made the running total overflow', () => {
    const values = ['1.7e308', '1.7e308', '-1.7e308', '-1.7e308', '3e-320', '4e-320'];
    for (const [i, v] of values.entries())
      index.upsert(entry(`mix/n${i}.md`, `---\nv: ${v}\n---\nx`));
    expect(run({ pathPrefix: 'mix', sum: ['v'], countOnly: true }).sums?.v).toBe(3e-320 + 4e-320);
  });
});
