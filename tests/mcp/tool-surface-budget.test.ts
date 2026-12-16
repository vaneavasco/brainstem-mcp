import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CondSchema, SearchCondSchema } from '../../src/tools/args.ts';
import { type Harness, startHarness } from '../tools/harness.ts';

// What the tool list puts in front of the model in every conversation: each tool's name, its
// description and its input schema (output schemas are not part of the tool definition the model
// gets, so they are not counted). Measured 2026-12-15 through this harness, on the merged v0.11.0
// code: 34,467 characters over 32 tools; the whole tools/list JSON, output schemas included, is
// 61,693 (61,538 before brainstem_ping's output schema gained index.workers). Raising a limit is a
// deliberate act: this text is sent to the model in every conversation.
// Measured 34,467 plus 3 percent, rounded up.
const MAX_TOTAL_CHARS = 35_502;
const MAX_TOOL_CHARS = 6_000;
// JSON.stringify of the whole tools/list `tools` array, output schemas included. Measured
// 61,693 plus 3 percent, rounded up.
const MAX_LIST_JSON_CHARS = 63_544;

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

describe('tool surface budget', () => {
  it('keeps the model-visible text of the tool list within its budget', async () => {
    const { tools } = await h.client.listTools();
    const sizes = tools
      .map((t) => ({
        name: t.name,
        chars: t.name.length + (t.description ?? '').length + JSON.stringify(t.inputSchema).length,
      }))
      .sort((a, b) => b.chars - a.chars);
    const total = sizes.reduce((sum, t) => sum + t.chars, 0);
    const table = sizes.map((t) => `${String(t.chars).padStart(6)}  ${t.name}`).join('\n');
    const report = `${tools.length} tools, ${total} characters (limits: ${MAX_TOTAL_CHARS} in all, ${MAX_TOOL_CHARS} per tool), largest first:\n${table}`;
    expect(total, report).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
    expect(sizes[0]?.chars, report).toBeLessThanOrEqual(MAX_TOOL_CHARS);
  });

  it('describes the shared expectedHash and where-operator arguments briefly', async () => {
    const { tools } = await h.client.listTools();
    const found: { tool: string; text: string }[] = [];
    const walk = (node: unknown, tool: string, key?: string): void => {
      if (Array.isArray(node)) {
        for (const n of node) walk(n, tool);
      } else if (node && typeof node === 'object') {
        const o = node as Record<string, unknown>;
        if (key === 'expectedHash' && typeof o.description === 'string') {
          found.push({ tool, text: o.description });
        }
        for (const [k, v] of Object.entries(o)) walk(v, tool, k);
      }
    };
    for (const t of tools) walk(t.inputSchema, t.name);
    expect(found.length).toBeGreaterThan(10);
    for (const f of found) {
      expect(f.text.length, `${f.tool}: ${f.text}`).toBeLessThanOrEqual(80);
    }

    const opText = (tool: string): string => {
      const schema = tools.find((t) => t.name === tool)?.inputSchema as unknown as {
        properties: { where: { items: { properties: { op: { description: string } } } } };
      };
      return schema.properties.where.items.properties.op.description;
    };
    expect(opText('vault_search').length).toBeLessThan(60);
    expect(opText('vault_query')).toContain('FULL match');
  });

  it('keeps the whole tools/list payload, output schemas included, within its budget', async () => {
    const { tools } = await h.client.listTools();
    const chars = JSON.stringify(tools).length;
    expect(chars).toBeLessThanOrEqual(MAX_LIST_JSON_CHARS);
  });

  it('validates a where condition the same way on vault_query and vault_search', () => {
    const inputs: unknown[] = [
      { field: 'status', op: 'eq', value: 'open' },
      { field: 'status', op: 'exists' },
      { field: 'status', op: 'like', value: 'open' },
      { field: 'status', op: 'eq', extra: true },
      { field: '', op: 'eq' },
      { field: 5, op: 'eq' },
      { op: 'eq' },
      'status',
    ];
    for (const input of inputs) {
      expect(SearchCondSchema.safeParse(input).success, JSON.stringify(input)).toBe(
        CondSchema.safeParse(input).success,
      );
    }
    expect(CondSchema.safeParse(inputs[0]).success).toBe(true);
    expect(CondSchema.safeParse(inputs[2]).success).toBe(false);
    expect(CondSchema.safeParse(inputs[3]).success).toBe(false);
    expect(CondSchema.safeParse(inputs[5]).success).toBe(false);
  });
});
