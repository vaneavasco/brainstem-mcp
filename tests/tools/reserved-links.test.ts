import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';
import { type Harness, startHarness, text } from './harness.ts';

const ENGINES: { name: string; ripgrepPath: string | null }[] = [
  { name: 'builtin', ripgrepPath: null },
  ...(TEST_RIPGREP !== null ? [{ name: 'ripgrep', ripgrepPath: TEST_RIPGREP }] : []),
];

describe.each(ENGINES)(
  'the tools behind a link to the reserved folder or the root ($name)',
  (engine) => {
    let h: Harness;

    afterEach(async () => {
      await h.close();
    });

    async function setup(): Promise<void> {
      h = await startHarness(undefined, engine.ripgrepPath);
      await fs.mkdir(path.join(h.root, '_brainstem'), { recursive: true });
      await fs.writeFile(path.join(h.root, '_brainstem', 'instructions.md'), 'reserved needle\n');
      await h.call('vault_write', { path: 'notes/a.md', content: 'ordinary needle\n' });
      await fs.symlink(
        path.join(h.root, '_brainstem'),
        path.join(h.root, 'notes', 'alias'),
        'junction',
      );
      await fs.symlink(h.root, path.join(h.root, 'notes', 'up'), 'junction');
    }

    it.each([
      ['notes/alias', 'instructions.md'],
      ['notes/up', '_brainstem/instructions.md'],
    ])(
      'vault_read, vault_list and vault_search through %s say the path is not accessible',
      async (lnk, file) => {
        await setup();
        const results = [
          await h.call('vault_read', { path: `${lnk}/${file}` }),
          await h.call('vault_list', { path: lnk, depth: 3 }),
          await h.call('vault_search', { query: 'needle', pathPrefix: lnk }),
        ];
        for (const r of results) {
          expect(r.isError).toBe(true);
          expect(text(r)).toMatch(/^INVALID_PATH: .*not accessible/);
          expect(text(r)).not.toContain('reserved needle');
          expect(text(r)).not.toContain('instructions.md');
        }
      },
    );
  },
);
