import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostTarget, type RipgrepAsset } from '../../scripts/ripgrep-vendor.ts';
import {
  type EnsureRipgrepDeps,
  ensureHostRipgrep,
  readFetchFailure,
  tryEnsureHostRipgrep,
} from '../../src/cli/ripgrep-fetch.ts';
import type { RipgrepProbe } from '../../src/storage/ripgrep-locate.ts';

const enc = new TextEncoder();
const LICENSES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'];
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

function tarEntry(name: string, content: Uint8Array): Uint8Array {
  const header = new Uint8Array(512);
  const put = (text: string, at: number) => header.set(enc.encode(text), at);
  put(name, 0);
  put(octal(0o644, 8), 100);
  put(octal(content.length, 12), 124);
  put('0', 156);
  put('ustar\0', 257);
  put('00', 263);
  put('        ', 148);
  let sum = 0;
  for (const b of header) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const padded = new Uint8Array(Math.ceil(content.length / 512) * 512);
  padded.set(content);
  const out = new Uint8Array(512 + padded.length);
  out.set(header);
  out.set(padded, 512);
  return out;
}

/** A tiny pinned asset for THIS machine's target, so the code under test picks it. */
function fixture() {
  const top = 'ripgrep-1.0.0-fixture';
  const entries = ['rg', ...LICENSES].map((n) => tarEntry(`${top}/${n}`, enc.encode(`file ${n}`)));
  const body = [...entries, new Uint8Array(1024)];
  const all = new Uint8Array(body.reduce((n, e) => n + e.length, 0));
  let at = 0;
  for (const e of body) {
    all.set(e, at);
    at += e.length;
  }
  const data = gzipSync(all);
  const asset: RipgrepAsset = {
    target: hostTarget(),
    archive: `${top}.tar.gz`,
    sha256: createHash('sha256').update(data).digest('hex'),
    binary: 'rg',
  };
  return { data, asset };
}

const notFound = async (): Promise<RipgrepProbe> => ({ location: null });
const found = async (): Promise<RipgrepProbe> => ({
  location: { path: 'x', source: 'path', version: '14.1.0' },
});

describe('ensureHostRipgrep', () => {
  let dir: string;
  let vendorDir: string;
  let warnings: string[];
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rg-fetch-'));
    vendorDir = path.join(dir, 'vendor', 'ripgrep');
    warnings = [];
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const marker = () => path.join(vendorDir, '.fetch-failed');
  const binary = () => path.join(vendorDir, hostTarget(), 'rg');
  const exists = (f: string) =>
    fs.stat(f).then(
      () => true,
      () => false,
    );

  function deps(over: Partial<EnsureRipgrepDeps> = {}): EnsureRipgrepDeps {
    const { data, asset } = fixture();
    return {
      vendorDir,
      locate: notFound,
      fetchArchive: async () => data,
      assets: [asset],
      now: () => NOW,
      env: {},
      warn: (line) => warnings.push(line),
      ...over,
    };
  }

  it('answers present, and touches nothing, when a ripgrep is already found', async () => {
    let called = false;
    const out = await ensureHostRipgrep(
      deps({
        locate: found,
        fetchArchive: async () => {
          called = true;
          return new Uint8Array();
        },
      }),
    );
    expect(out).toBe('present');
    expect(called).toBe(false);
    expect(warnings).toEqual([]);
    expect(await exists(vendorDir)).toBe(false);
  });

  it('fetches the pinned asset into vendor/<target>/, with one line when it starts and one when it ends', async () => {
    const out = await ensureHostRipgrep(deps());
    expect(out).toBe('fetched');
    expect(await fs.readFile(binary(), 'utf8')).toBe('file rg');
    expect(await exists(marker())).toBe(false);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/fetching ripgrep/);
    expect(warnings[1]).toMatch(/ripgrep .* ready/);
  });

  it('a success removes an old failure marker', async () => {
    await fs.mkdir(vendorDir, { recursive: true });
    await fs.writeFile(marker(), `${new Date(NOW - 30 * HOUR).toISOString()}\n`);
    expect(await ensureHostRipgrep(deps())).toBe('fetched');
    expect(await exists(marker())).toBe(false);
  });

  it('a hash mismatch fails, writes the marker and leaves no binary', async () => {
    const out = await ensureHostRipgrep(
      deps({ fetchArchive: async () => enc.encode('not the pinned archive') }),
    );
    expect(out).toBe('failed');
    expect(await exists(binary())).toBe(false);
    expect(await exists(path.join(vendorDir, hostTarget()))).toBe(false);
    expect((await fs.readFile(marker(), 'utf8')).trim()).toBe(new Date(NOW).toISOString());
    expect(warnings).toHaveLength(2);
    expect(warnings[1]).toMatch(/sha256 mismatch/);
  });

  it('a network error fails, writes the marker and leaves no binary', async () => {
    const out = await ensureHostRipgrep(
      deps({
        fetchArchive: async () => {
          throw new Error('getaddrinfo ENOTFOUND');
        },
      }),
    );
    expect(out).toBe('failed');
    expect(await exists(binary())).toBe(false);
    expect(await exists(marker())).toBe(true);
  });

  it('a timeout fails, writes the marker, and a late answer writes nothing', async () => {
    const { data } = fixture();
    let release: (b: Uint8Array) => void = () => {};
    const late = new Promise<Uint8Array>((resolve) => {
      release = resolve;
    });
    const out = await ensureHostRipgrep(deps({ timeoutMs: 20, fetchArchive: () => late }));
    expect(out).toBe('failed');
    expect(await exists(marker())).toBe(true);
    release(data);
    await new Promise((r) => setTimeout(r, 50));
    expect(await exists(binary())).toBe(false);
    expect(warnings[1]).toMatch(/timed out/);
  });

  it('no pinned asset for this machine is a failure too, without a download', async () => {
    let called = false;
    const out = await ensureHostRipgrep(
      deps({
        assets: [],
        fetchArchive: async () => {
          called = true;
          return new Uint8Array();
        },
      }),
    );
    expect(out).toBe('failed');
    expect(called).toBe(false);
    expect(await exists(marker())).toBe(true);
  });

  it('a marker younger than 24 hours means no attempt; an older one means a new one', async () => {
    await fs.mkdir(vendorDir, { recursive: true });
    await fs.writeFile(marker(), `${new Date(NOW - 23 * HOUR).toISOString()}\n`);
    let calls = 0;
    const counting = async () => {
      calls++;
      return fixture().data;
    };
    expect(await ensureHostRipgrep(deps({ fetchArchive: counting }))).toBe('skipped');
    expect(calls).toBe(0);
    expect(warnings).toEqual([]);

    await fs.writeFile(marker(), `${new Date(NOW - 25 * HOUR).toISOString()}\n`);
    // fixture() builds a fresh asset each call but the bytes are deterministic, so hashes agree.
    expect(await ensureHostRipgrep(deps({ fetchArchive: counting }))).toBe('fetched');
    expect(calls).toBe(1);
  });

  it('an unreadable marker does not block an attempt', async () => {
    await fs.mkdir(vendorDir, { recursive: true });
    await fs.writeFile(marker(), 'garbage');
    expect(await ensureHostRipgrep(deps())).toBe('fetched');
  });

  it('BRAINSTEM_NO_RIPGREP_FETCH=1 switches the fetch off', async () => {
    let called = false;
    const out = await ensureHostRipgrep(
      deps({
        env: { BRAINSTEM_NO_RIPGREP_FETCH: '1' },
        fetchArchive: async () => {
          called = true;
          return new Uint8Array();
        },
      }),
    );
    expect(out).toBe('skipped');
    expect(called).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('answers skipped when the vendor script is not there (Docker image, packaged install)', async () => {
    const out = await ensureHostRipgrep(
      deps({ vendorScript: path.join(dir, 'no-such-script.ts') }),
    );
    expect(out).toBe('skipped');
    expect(warnings).toEqual([]);
  });

  it('a marker that cannot be removed still answers fetched', async () => {
    // A directory in the marker's place: rm without recursive fails on every platform.
    await fs.mkdir(marker(), { recursive: true });
    expect(await ensureHostRipgrep(deps())).toBe('fetched');
    expect(await fs.readFile(binary(), 'utf8')).toBe('file rg');
  });

  it('a marker dated in the future does not block an attempt', async () => {
    await fs.mkdir(vendorDir, { recursive: true });
    await fs.writeFile(marker(), `${new Date(NOW + 24 * HOUR).toISOString()}\n`);
    expect(await ensureHostRipgrep(deps())).toBe('fetched');
  });

  it('a bundled binary that is there but cannot run is skipped, with one line and no fetch', async () => {
    let called = false;
    const out = await ensureHostRipgrep(
      deps({
        locate: async () => ({ location: null, bundledError: 'EACCES' }),
        fetchArchive: async () => {
          called = true;
          return new Uint8Array();
        },
      }),
    );
    expect(out).toBe('skipped');
    expect(called).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('EACCES');
    expect(warnings[0]).not.toMatch(/fetching|ready/);
    expect(warnings[0]).not.toContain(dir);
  });

  describe('tryEnsureHostRipgrep', () => {
    it('hands back the answer of ensureHostRipgrep', async () => {
      expect(await tryEnsureHostRipgrep(deps(), async () => 'present')).toBe('present');
      expect(warnings).toEqual([]);
    });

    it('never throws: a throw becomes one stderr line and a failed answer', async () => {
      const out = await tryEnsureHostRipgrep(deps(), async () => {
        throw new Error('boom');
      });
      expect(out).toBe('failed');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('boom');
    });
  });

  it('readFetchFailure reads the marker time, or null', async () => {
    expect(await readFetchFailure(vendorDir)).toBeNull();
    await fs.mkdir(vendorDir, { recursive: true });
    await fs.writeFile(marker(), `${new Date(NOW).toISOString()}\n`);
    expect((await readFetchFailure(vendorDir))?.getTime()).toBe(NOW);
  });

  it('writes nothing to stdout on any path', async () => {
    const written: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      await ensureHostRipgrep(deps());
      await ensureHostRipgrep(deps({ fetchArchive: async () => enc.encode('bad') }));
    } finally {
      process.stdout.write = orig;
    }
    expect(written).toEqual([]);
  });

  it('keeps the script URL form importable (pathToFileURL on every platform)', () => {
    expect(pathToFileURL(path.join(dir, 'x.ts')).href.startsWith('file:')).toBe(true);
  });
});
