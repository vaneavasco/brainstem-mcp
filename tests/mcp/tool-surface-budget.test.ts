import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Harness, startHarness } from '../tools/harness.ts';

// What the tool list puts in front of the model in every conversation: each tool's name, its
// description and its input schema (output schemas are not part of the tool definition the model
// gets, so they are not counted). Measured 2026-12-10 through this harness: 37,053 characters
// over 32 tools, the largest being vault_transaction (5,504), then vault_query (2,916),
// vault_search (2,445), vault_canvas_add_node (2,341) and vault_append (1,810). Raising a limit
// is a deliberate act: this text is sent to the model in every conversation.
const MAX_TOTAL_CHARS = 40_000;
const MAX_TOOL_CHARS = 6_000;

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
});
