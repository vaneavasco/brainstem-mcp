import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMcpConfigForManifest, v0_3 } from '@anthropic-ai/mcpb';
import { describe, expect, it } from 'vitest';
import { writeManifest } from '../../scripts/bundle-manifest.ts';

async function manifest(): Promise<Record<string, unknown>> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-manifest-test-'));
  try {
    return await writeManifest(path.join(dir, 'manifest.json'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('the extension setting for polling', () => {
  it('is an optional number from 0 to 60,000 that defaults to 0, in plain words', async () => {
    const config = (await manifest()).user_config as Record<string, Record<string, unknown>>;
    const field = config.watch_poll_ms;
    expect(field).toMatchObject({ type: 'number', default: 0, min: 0, max: 60_000 });
    expect(field?.required).toBe(false);
    // for a person who is not a developer: what it is for, that 0 is off, and a value to type
    expect(field?.title).toBe('Check for changes by scanning (ms)');
    const description = String(field?.description);
    expect(description).toMatch(/network drive/i);
    expect(description).toMatch(/0/);
    expect(description).toContain('2000');
    // outside changes are late (the timed check, five minutes), never missing
    expect(description).toMatch(/late/);
    expect(description).not.toMatch(/not at all/);
  });

  it('reaches the server as VAULT_WATCH_POLL_MS, with the default 0 or a typed number', async () => {
    const m = await manifest();
    const parsed = v0_3.McpbManifestSchema.safeParse(m);
    expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    if (!parsed.success) return;
    const defaulted = await getMcpConfigForManifest({
      manifest: parsed.data,
      extensionPath: path.join(os.tmpdir(), 'ext'),
      systemDirs: {},
      userConfig: { vault: path.join(os.tmpdir(), 'v') },
      pathSeparator: path.sep,
      logger: undefined,
    });
    expect(defaulted?.env?.VAULT_WATCH_POLL_MS).toBe('0');
    const typed = await getMcpConfigForManifest({
      manifest: parsed.data,
      extensionPath: path.join(os.tmpdir(), 'ext'),
      systemDirs: {},
      userConfig: { vault: path.join(os.tmpdir(), 'v'), watch_poll_ms: 2000 },
      pathSeparator: path.sep,
      logger: undefined,
    });
    expect(typed?.env?.VAULT_WATCH_POLL_MS).toBe('2000');
  });
});
