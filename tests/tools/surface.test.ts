import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';
import { type Harness, startHarness } from './harness.ts';

const EXPECTED = [
  'vault_read',
  'vault_batch_read',
  'vault_write',
  'vault_write_binary',
  'vault_edit',
  'vault_append',
  'vault_frontmatter_update',
  'vault_batch_frontmatter_update',
  'vault_search',
  'vault_search_frontmatter',
  'vault_list',
  'vault_move',
  'vault_delete',
  'vault_canvas_read',
  'vault_canvas_add_node',
  'vault_canvas_add_edge',
  'vault_canvas_update_node',
  'vault_canvas_remove',
  'vault_daily_note_path',
  'vault_daily_note_read',
  'vault_daily_note_append',
  'vault_analytics_summary',
  'vault_analytics_findings',
  'vault_links',
  'vault_tags',
  'vault_outline',
  'vault_transaction',
  'vault_query',
  'vault_recent',
  'vault_create_from_template',
];

// [readOnlyHint, destructiveHint, idempotentHint] of every tool the server lists. A client may
// repeat an idempotent call after a dropped connection, so a wrong hint here means a doubled write.
const HINTS: Record<string, [boolean, boolean, boolean]> = {
  brainstem_ping: [true, false, true],
  brainstem_guide: [true, false, true],
  vault_read: [true, false, true],
  vault_batch_read: [true, false, true],
  vault_write: [false, true, true],
  vault_write_binary: [false, true, true],
  vault_edit: [false, true, false],
  vault_append: [false, false, false],
  vault_frontmatter_update: [false, true, true],
  vault_batch_frontmatter_update: [false, true, true],
  vault_search: [true, false, true],
  vault_search_frontmatter: [true, false, true],
  vault_list: [true, false, true],
  vault_move: [false, true, false],
  vault_delete: [false, true, false],
  vault_canvas_read: [true, false, true],
  vault_canvas_add_node: [false, false, false],
  vault_canvas_add_edge: [false, false, false],
  vault_canvas_update_node: [false, true, true],
  vault_canvas_remove: [false, true, true],
  vault_daily_note_path: [true, false, true],
  vault_daily_note_read: [true, false, true],
  vault_daily_note_append: [false, false, false],
  vault_analytics_summary: [true, false, true],
  vault_analytics_findings: [true, false, true],
  vault_links: [true, false, true],
  vault_tags: [true, false, true],
  vault_outline: [true, false, true],
  vault_query: [true, false, true],
  vault_recent: [true, false, true],
  vault_transaction: [false, true, false],
  vault_create_from_template: [false, false, false],
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

describe('tool surface parity', () => {
  it('every listed tool carries exactly the annotations its behaviour calls for', async () => {
    const { tools } = await h.client.listTools();
    const listed = Object.fromEntries(
      tools.map((t) => [
        t.name,
        [
          t.annotations?.readOnlyHint,
          t.annotations?.destructiveHint,
          t.annotations?.idempotentHint,
        ],
      ]),
    );
    expect(listed).toEqual(HINTS);
  });

  it('points a model that never saw the connection instructions at brainstem_guide from the entry tools', async () => {
    const { tools } = await h.client.listTools();
    for (const name of ['vault_list', 'vault_search', 'vault_query', 'vault_read']) {
      expect(tools.find((t) => t.name === name)?.description, name).toContain('brainstem_guide');
    }
  });

  it("output schemas stay open to new fields: a client that cached yesterday's tool list must not reject tomorrow's result", async () => {
    const { tools } = await h.client.listTools();
    const closed: string[] = [];
    const walk = (node: unknown, where: string): void => {
      if (!node || typeof node !== 'object') return;
      const o = node as Record<string, unknown>;
      if (o.type === 'object' && o.additionalProperties === false) closed.push(where);
      for (const [k, v] of Object.entries(o)) walk(v, `${where}.${k}`);
    };
    for (const tool of tools) if (tool.outputSchema) walk(tool.outputSchema, tool.name);
    expect(closed).toEqual([]);
  });

  it('input schemas are closed at every level: an argument nobody declared is refused', async () => {
    const { tools } = await h.client.listTools();
    // JSON Canvas is extensible by design: a canvas node, edge or patch may carry properties this
    // server does not know, and they are written through. Everything else names its keys.
    const OPEN_BY_DESIGN =
      /^vault_canvas_(add_node|add_edge|update_node)\.properties\.(node|edge|patch)/;
    const open: string[] = [];
    const walk = (node: unknown, where: string): void => {
      if (!node || typeof node !== 'object') return;
      const o = node as Record<string, unknown>;
      const named = o.properties && Object.keys(o.properties as object).length > 0;
      if (named && o.additionalProperties !== false && !OPEN_BY_DESIGN.test(where))
        open.push(where);
      for (const [k, v] of Object.entries(o)) walk(v, `${where}.${k}`);
    };
    for (const tool of tools) walk(tool.inputSchema, tool.name);
    expect(open).toEqual([]);
  });

  it('exposes exactly the 30 vault tools plus brainstem_ping and brainstem_guide, each with title, description and full annotations', async () => {
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...EXPECTED, 'brainstem_guide', 'brainstem_ping'].sort(),
    );
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description?.length ?? 0, tool.name).toBeGreaterThan(20);
      expect(tool.description?.length ?? 0, tool.name).toBeLessThan(600);
      for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
        expect(
          typeof (tool.annotations as Record<string, unknown>)[key],
          `${tool.name}.${key}`,
        ).toBe('boolean');
      }
    }
    const readOnly = tools
      .filter((t) => t.annotations?.readOnlyHint)
      .map((t) => t.name)
      .sort();
    expect(readOnly).toEqual([
      'brainstem_guide',
      'brainstem_ping',
      'vault_analytics_findings',
      'vault_analytics_summary',
      'vault_batch_read',
      'vault_canvas_read',
      'vault_daily_note_path',
      'vault_daily_note_read',
      'vault_links',
      'vault_list',
      'vault_outline',
      'vault_query',
      'vault_read',
      'vault_recent',
      'vault_search',
      'vault_search_frontmatter',
      'vault_tags',
    ]);
  });

  it('only the whole-note reads declare a result-size hint, and a maximal read fits under it', async () => {
    const { tools } = await h.client.listTools();
    const hinted = tools
      .filter(
        (t) =>
          (t._meta as Record<string, unknown> | undefined)?.['anthropic/maxResultSizeChars'] !==
          undefined,
      )
      .map((t) => [t.name, (t._meta as Record<string, unknown>)['anthropic/maxResultSizeChars']]);
    expect(hinted.sort()).toEqual([
      ['vault_daily_note_read', 200_000],
      ['vault_read', 200_000],
    ]);
    const line = 'An ordinary sentence of prose with "quotes" and words, nothing special.\n';
    const content = line.repeat(Math.ceil(120_000 / line.length)).slice(0, 120_000);
    await h.call('vault_write', { path: 'long-prose.md', content });
    const r = await h.call('vault_read', { path: 'long-prose.md' });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.structuredContent).length).toBeLessThan(200_000);
  });

  it('is deterministic across two listings (prompt-cache friendly)', async () => {
    const a = await h.client.listTools();
    const b = await h.client.listTools();
    expect(JSON.stringify(a.tools)).toBe(JSON.stringify(b.tools));
  });
});

describe('brainstem_ping search.regexEngine', () => {
  it('reports "builtin" when the adapter was created without ripgrep', async () => {
    const builtin = await startHarness(undefined, null);
    try {
      const ping = await builtin.call('brainstem_ping');
      expect((ping.structuredContent as { search: { regexEngine: string } }).search).toEqual({
        regexEngine: 'builtin',
      });
    } finally {
      await builtin.close();
    }
  });

  it.skipIf(TEST_RIPGREP === null)(
    'reports "ripgrep" when a real binary is available',
    async () => {
      const rg = await startHarness(undefined, TEST_RIPGREP);
      try {
        const ping = await rg.call('brainstem_ping');
        expect((ping.structuredContent as { search: { regexEngine: string } }).search).toEqual({
          regexEngine: 'ripgrep',
        });
      } finally {
        await rg.close();
      }
    },
  );

  it.skipIf(TEST_RIPGREP === null)('brainstem_ping names the ripgrep in use', async () => {
    const h = await startHarness(undefined, TEST_RIPGREP, undefined, undefined, false, {
      ripgrep: { location: { path: 'unused', source: 'bundled', version: '16.0.0' } },
    });
    try {
      const ping = await h.call('brainstem_ping');
      expect((ping.structuredContent as { search: unknown }).search).toEqual({
        regexEngine: 'ripgrep',
        ripgrep: { source: 'bundled', version: '16.0.0' },
      });
    } finally {
      await h.close();
    }
  });

  it('brainstem_ping carries the reason a bundled ripgrep was not used', async () => {
    const h = await startHarness(undefined, null, undefined, undefined, false, {
      ripgrep: { location: null, bundledError: 'EACCES' },
    });
    try {
      const ping = await h.call('brainstem_ping');
      expect((ping.structuredContent as { search: unknown }).search).toEqual({
        regexEngine: 'builtin',
        bundledRipgrepError: 'EACCES',
      });
    } finally {
      await h.close();
    }
  });
});
