import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_TOOL_INPUT_ELEMENTS } from '../../src/storage/limits.ts';
import { type Harness, startHarness, text } from '../tools/harness.ts';

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

describe('maxToolInputElements', () => {
  it('refuses a call whose arguments hold more elements than the bound, before the schema runs', async () => {
    await fs.writeFile(path.join(h.root, 'kept.md'), 'untouched\n');
    // vault_batch_read's own schema allows 20 paths: without the bound the schema would still
    // have to walk all of these before it said so.
    const paths = Array.from({ length: MAX_TOOL_INPUT_ELEMENTS + 1 }, () => 'kept.md');
    const result = await h.call('vault_batch_read', { paths });
    // The SDK answers with an ordinary tool-error result (not a JSON-RPC error): its text names
    // the bound, and it lacks the "Input validation error:" prefix a schema refusal carries.
    expect(result.isError).toBe(true);
    expect(text(result)).toBe(
      `Invalid arguments for tool vault_batch_read: arguments contain more than the maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`,
    );
    const schemaRefusal = await h.call('vault_batch_read', { paths: paths.slice(0, 21) });
    expect(text(schemaRefusal)).toMatch(/^Input validation error: .*<=20 items/);
    expect(await fs.readFile(path.join(h.root, 'kept.md'), 'utf8')).toBe('untouched\n');
  });

  it('refuses a write call of that size without creating anything', async () => {
    const ops = Array.from({ length: MAX_TOOL_INPUT_ELEMENTS + 1 }, (_, i) => ({
      op: 'write',
      path: `bounded/${i}.md`,
      content: 'x',
    }));
    const result = await h.call('vault_transaction', { ops });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(`maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`);
    await expect(fs.stat(path.join(h.root, 'bounded'))).rejects.toThrow();
  });

  it('still takes the largest shapes the tools allow', async () => {
    // vault_batch_read at its 20-path limit, vault_transaction at its 20-op limit.
    for (let i = 0; i < 20; i++) await fs.writeFile(path.join(h.root, `n${i}.md`), `note ${i}\n`);
    const read = await h.call('vault_batch_read', {
      paths: Array.from({ length: 20 }, (_, i) => `n${i}.md`),
    });
    expect(read.isError, text(read)).toBeFalsy();
    const tx = await h.call('vault_transaction', {
      ops: Array.from({ length: 20 }, (_, i) => ({
        op: 'write',
        path: `ok/${i}.md`,
        content: `body ${i}\n`,
      })),
    });
    expect(tx.isError, text(tx)).toBeFalsy();
    expect((tx.structuredContent as { applied: boolean }).applied).toBe(true);
  });
});
