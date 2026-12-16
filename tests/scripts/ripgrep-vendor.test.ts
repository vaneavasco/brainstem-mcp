import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, zipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostTarget,
  RIPGREP_ASSETS,
  RIPGREP_VERSION,
  type RipgrepAsset,
  type VendoredBinary,
  vendorRipgrep,
} from '../../scripts/ripgrep-vendor.ts';

const enc = new TextEncoder();
const LICENSES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'];

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function octal(value: number, width: number): string {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

/** One ustar entry: a 512-byte header, then the content padded to a 512-byte boundary. */
function tarEntry(
  name: string,
  content: Uint8Array,
  opts: { prefix?: string; type?: string } = {},
): Uint8Array {
  const header = new Uint8Array(512);
  const put = (text: string, at: number) => header.set(enc.encode(text), at);
  put(name, 0);
  put(octal(0o644, 8), 100);
  put(octal(content.length, 12), 124);
  put(opts.type ?? '0', 156);
  put('ustar\0', 257);
  put('00', 263);
  put(opts.prefix ?? '', 345);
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

function tarGz(entries: Uint8Array[]): Uint8Array {
  const body = [...entries, new Uint8Array(1024)];
  const all = new Uint8Array(body.reduce((n, e) => n + e.length, 0));
  let at = 0;
  for (const e of body) {
    all.set(e, at);
    at += e.length;
  }
  return gzipSync(all);
}

function fixtureFiles(top: string, binary: string, binaryBytes: Uint8Array) {
  return {
    [`${top}/${binary}`]: binaryBytes,
    ...Object.fromEntries(LICENSES.map((l) => [`${top}/${l}`, enc.encode(`licence ${l}`)])),
    [`${top}/README.md`]: enc.encode('not wanted'),
  };
}

function tarFixture(top: string, binary: string, bytes: Uint8Array): Uint8Array {
  const files = fixtureFiles(top, binary, bytes);
  const entries = [tarEntry(`${top}/`, new Uint8Array(0), { type: '5' })];
  for (const [name, content] of Object.entries(files)) entries.push(tarEntry(name, content));
  return tarGz(entries);
}

function zipFixture(top: string, binary: string, bytes: Uint8Array): Uint8Array {
  return zipSync(fixtureFiles(top, binary, bytes));
}

function fixtureAsset(
  target: string,
  archive: string,
  binary: 'rg' | 'rg.exe',
  data: Uint8Array,
): RipgrepAsset {
  return { target, archive, sha256: sha256(data), binary };
}

describe('ripgrep vendor script', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rg-vendor-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const rgBytes = enc.encode('fake rg binary');
  const exeBytes = enc.encode('fake rg.exe binary');

  function fixtures() {
    const tgz = tarFixture('ripgrep-1.0.0-x86_64-unknown-linux-musl', 'rg', rgBytes);
    const zip = zipFixture('ripgrep-1.0.0-x86_64-pc-windows-msvc', 'rg.exe', exeBytes);
    const linuxAsset = fixtureAsset(
      'linux-x64',
      'ripgrep-1.0.0-x86_64-unknown-linux-musl.tar.gz',
      'rg',
      tgz,
    );
    const winAsset = fixtureAsset(
      'win32-x64',
      'ripgrep-1.0.0-x86_64-pc-windows-msvc.zip',
      'rg.exe',
      zip,
    );
    const assets = [linuxAsset, winAsset];
    const archives = new Map([
      [linuxAsset.archive, tgz],
      [winAsset.archive, zip],
    ]);
    const calls: string[] = [];
    const fetchArchive = async (url: string) => {
      calls.push(url);
      const bytes = archives.get(url.slice(url.lastIndexOf('/') + 1));
      if (!bytes) throw new Error(`unexpected url ${url}`);
      return bytes;
    };
    return { assets, linuxAsset, calls, fetchArchive };
  }

  it('unpacks a .tar.gz without loading fflate (only the zip needs it)', async () => {
    vi.resetModules();
    vi.doMock('fflate', () => {
      throw new Error('fflate must not be loaded for a .tar.gz');
    });
    try {
      const fresh = await import('../../scripts/ripgrep-vendor.ts');
      const { assets, linuxAsset, fetchArchive } = fixtures();
      const out = await fresh.vendorRipgrep({
        vendorDir: dir,
        assets,
        targets: ['linux-x64'],
        fetchArchive,
      });
      expect(out.map((r) => r.target)).toEqual(['linux-x64']);
      expect(await fs.readFile(path.join(dir, linuxAsset.target, 'rg'))).toEqual(
        Buffer.from(rgBytes),
      );
    } finally {
      vi.doUnmock('fflate');
      vi.resetModules();
    }
  });

  it('pins ripgrep 16.0.0 for four targets', () => {
    expect(RIPGREP_VERSION).toBe('16.0.0');
    expect(RIPGREP_ASSETS.map((a) => `${a.target} ${a.archive} ${a.sha256} ${a.binary}`)).toEqual([
      'win32-x64 ripgrep-16.0.0-x86_64-pc-windows-msvc.zip f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931 rg.exe',
      'darwin-arm64 ripgrep-16.0.0-aarch64-apple-darwin.tar.gz 5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1 rg',
      'darwin-x64 ripgrep-16.0.0-x86_64-apple-darwin.tar.gz aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa rg',
      'linux-x64 ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz 54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0 rg',
    ]);
  });

  it('refuses an archive whose hash differs and writes nothing for it', async () => {
    const { linuxAsset, fetchArchive } = fixtures();
    const tampered = [{ ...linuxAsset, sha256: 'a'.repeat(64) }];
    const attempt = vendorRipgrep({ vendorDir: dir, assets: tampered, fetchArchive });
    await expect(attempt).rejects.toThrow(/sha256/i);
    await expect(attempt).rejects.toThrow(linuxAsset.archive);
    // The message carries both the pinned and the actual hash.
    await expect(attempt).rejects.toThrow('a'.repeat(64));
    await expect(attempt).rejects.toThrow(linuxAsset.sha256);
    await expect(fs.stat(path.join(dir, 'linux-x64'))).rejects.toThrow();
  });

  it('unpacks rg from a .tar.gz and rg.exe from a .zip, with the licence files and the notice', async () => {
    const { assets, linuxAsset, fetchArchive } = fixtures();
    const result = await vendorRipgrep({ vendorDir: dir, assets, fetchArchive });
    const [linux, win] = result as [VendoredBinary, VendoredBinary];
    expect(result).toEqual([
      { target: 'linux-x64', file: path.join(dir, 'linux-x64', 'rg'), fetched: true },
      { target: 'win32-x64', file: path.join(dir, 'win32-x64', 'rg.exe'), fetched: true },
    ]);
    expect(new Uint8Array(await fs.readFile(linux.file))).toEqual(rgBytes);
    expect(new Uint8Array(await fs.readFile(win.file))).toEqual(exeBytes);
    if (process.platform !== 'win32') {
      expect((await fs.stat(linux.file)).mode & 0o111).not.toBe(0);
    }
    expect(await fs.readFile(path.join(dir, 'linux-x64', '.archive-sha256'), 'utf8')).toBe(
      `${linuxAsset.sha256}\n`,
    );
    for (const l of LICENSES) {
      expect(await fs.readFile(path.join(dir, l), 'utf8')).toBe(`licence ${l}`);
    }
    expect(await fs.readFile(path.join(dir, 'NOTICE.md'), 'utf8')).toContain('ripgrep 16.0.0');
    await expect(fs.stat(path.join(dir, 'README.md'))).rejects.toThrow();
  });

  it('fetches nothing on a second run', async () => {
    const { assets, calls, fetchArchive } = fixtures();
    await vendorRipgrep({ vendorDir: dir, assets, fetchArchive });
    expect(calls).toHaveLength(2);
    const second = await vendorRipgrep({ vendorDir: dir, assets, fetchArchive });
    expect(calls).toHaveLength(2);
    expect(second.map((r) => r.fetched)).toEqual([false, false]);
  });

  it('restores a missing licence or notice file on a re-run', async () => {
    const { assets, calls, fetchArchive } = fixtures();
    await vendorRipgrep({ vendorDir: dir, assets, fetchArchive });
    await fs.rm(path.join(dir, 'COPYING'));
    await fs.rm(path.join(dir, 'NOTICE.md'));
    const again = await vendorRipgrep({ vendorDir: dir, assets, fetchArchive });
    expect(again.some((r) => r.fetched)).toBe(true);
    expect(calls.length).toBeGreaterThan(2);
    expect(await fs.readFile(path.join(dir, 'COPYING'), 'utf8')).toBe('licence COPYING');
    expect(await fs.readFile(path.join(dir, 'NOTICE.md'), 'utf8')).toContain('ripgrep 16.0.0');
  });

  it('leaves no temporary file in vendor/ when writing a licence file fails', async () => {
    const { assets, fetchArchive } = fixtures();
    // A folder where a licence file should go: the final rename cannot succeed.
    await fs.mkdir(path.join(dir, 'COPYING'), { recursive: true });
    await expect(
      vendorRipgrep({ vendorDir: dir, targets: ['linux-x64'], assets, fetchArchive }),
    ).rejects.toThrow();
    expect((await fs.readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('removes its temporary file when writing the binary fails', async () => {
    const { assets, fetchArchive } = fixtures();
    // A folder where the binary should go: the final rename cannot succeed, after the temporary
    // file was already written.
    await fs.mkdir(path.join(dir, 'linux-x64', 'rg'), { recursive: true });
    await expect(
      vendorRipgrep({ vendorDir: dir, targets: ['linux-x64'], assets, fetchArchive }),
    ).rejects.toThrow();
    expect(await fs.readdir(path.join(dir, 'linux-x64'))).toEqual(['rg']);
  });

  it('leaves out a target that has no pinned binary', async () => {
    expect(hostTarget('linux', 'arm64')).toBe('linux-arm64');
    const { assets, fetchArchive } = fixtures();
    const result = await vendorRipgrep({
      vendorDir: dir,
      targets: ['linux-arm64'],
      assets,
      fetchArchive,
    });
    expect(result).toEqual([]);
  });

  it('reads a tar entry whose name is split between the prefix and name fields', async () => {
    const top = 'ripgrep-1.0.0-x86_64-unknown-linux-musl';
    const entries = [
      tarEntry('rg', rgBytes, { prefix: top }),
      ...LICENSES.map((l) => tarEntry(l, enc.encode(`licence ${l}`), { prefix: top })),
    ];
    const tgz = tarGz(entries);
    const asset = fixtureAsset('linux-x64', `${top}.tar.gz`, 'rg', tgz);
    const [out] = await vendorRipgrep({
      vendorDir: dir,
      assets: [asset],
      fetchArchive: async () => tgz,
    });
    expect(new Uint8Array(await fs.readFile((out as VendoredBinary).file))).toEqual(rgBytes);
  });
});
