/**
 * `npm run vendor:ripgrep` — downloads the pinned official ripgrep release archives, verifies
 * each against its pinned SHA-256 BEFORE parsing a byte of it, and unpacks the binary plus the
 * licence files into `vendor/ripgrep/<platform>-<arch>/` (gitignored). The Claude Desktop bundle
 * ships these so the stdio server's search does not depend on a ripgrep being on the PATH.
 *
 * Layout written under the vendor folder:
 *   <target>/<rg|rg.exe>       the unmodified release binary (mode 0755)
 *   <target>/.archive-sha256   the pinned hash it came from; a re-run with a match fetches nothing
 *   COPYING, LICENSE-MIT, UNLICENSE, NOTICE.md
 *
 * `npm run vendor:ripgrep -- --host` vendors only this machine's target (and says so, exiting 0,
 * when there is none pinned). The ustar walker and zip reading are deliberately minimal: the
 * archives are fixed, hash-pinned release assets, not arbitrary input.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { isMainModule } from '../src/is-main.ts';

export const RIPGREP_VERSION = '16.0.0';

/** What `rg --pcre2-version` prints for the pinned release (its binaries statically include PCRE2). */
export const RIPGREP_PCRE2_VERSION = '10.45';

export interface RipgrepAsset {
  /** `${process.platform}-${process.arch}` */
  target: string;
  archive: string;
  /** SHA-256 of the archive. */
  sha256: string;
  binary: 'rg' | 'rg.exe';
}

export const RIPGREP_ASSETS: readonly RipgrepAsset[] = [
  {
    target: 'win32-x64',
    archive: 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip',
    sha256: 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931',
    binary: 'rg.exe',
  },
  {
    target: 'darwin-arm64',
    archive: 'ripgrep-16.0.0-aarch64-apple-darwin.tar.gz',
    sha256: '5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1',
    binary: 'rg',
  },
  {
    target: 'darwin-x64',
    archive: 'ripgrep-16.0.0-x86_64-apple-darwin.tar.gz',
    sha256: 'aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa',
    binary: 'rg',
  },
  {
    target: 'linux-x64',
    archive: 'ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz',
    sha256: '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0',
    binary: 'rg',
  },
];

export const RIPGREP_LICENSE_FILES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'] as const;

const NOTICE = `# Third-party software in this folder

ripgrep ${RIPGREP_VERSION} — https://github.com/BurntSushi/ripgrep — © Andrew Gallant, dual-licensed MIT or
Unlicense (see COPYING, LICENSE-MIT and UNLICENSE here). The binaries are the unmodified official
release assets; the SHA-256 of each archive is pinned in scripts/ripgrep-vendor.ts of
https://github.com/vaneavasco/brainstem-mcp.

The release binaries link PCRE2 statically (BSD-3-Clause WITH PCRE2-exception, see the LICENCE file
of https://github.com/PCRE2Project/pcre2). brainstem-mcp never enables it: \`--pcre2\` is never passed.
`;

export function hostTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}

export interface VendorRipgrepOptions {
  vendorDir: string;
  /** Default: every asset. */
  targets?: readonly string[];
  /** Default: RIPGREP_ASSETS (tests pass fixtures). */
  assets?: readonly RipgrepAsset[];
  /** Default: global fetch, three attempts 2 s apart. */
  fetchArchive?: (url: string) => Promise<Uint8Array>;
}

export interface VendoredBinary {
  target: string;
  file: string;
  fetched: boolean;
}

const repoRoot = path.resolve(import.meta.dirname, '..');
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function defaultFetchArchive(url: string): Promise<Uint8Array> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status !== 200) throw new Error(`GET ${url} answered ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < 3) await sleep(2000);
    }
  }
  throw lastError;
}

const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Regular files of a (decompressed) ustar archive, by full path. Every other type is skipped. */
function readTar(tar: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const text = (from: number, len: number) => {
    const raw = tar.subarray(from, from + len);
    const end = raw.indexOf(0);
    return new TextDecoder().decode(end === -1 ? raw : raw.subarray(0, end));
  };
  let at = 0;
  while (at + 512 <= tar.length) {
    if (tar[at] === 0) break; // end-of-archive block
    const name = text(at, 100);
    const size = Number.parseInt(text(at + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(tar[at + 156] ?? 0);
    const prefix = text(at + 345, 155);
    const start = at + 512;
    if (type === '0' || type === '\0') {
      files.set(prefix ? `${prefix}/${name}` : name, tar.slice(start, start + size));
    }
    at = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function unpack(asset: RipgrepAsset, data: Uint8Array): Promise<Map<string, Uint8Array>> {
  const top = asset.archive.replace(/\.(zip|tar\.gz)$/, '');
  const wanted = new Set([asset.binary, ...RIPGREP_LICENSE_FILES].map((f) => `${top}/${f}`));
  const found = new Map<string, Uint8Array>();
  if (asset.archive.endsWith('.zip')) {
    // Loaded only here: a .tar.gz needs nothing but node:zlib, and fflate stays out of a run
    // that never meets a zip.
    const { unzipSync } = await import('fflate');
    const entries = unzipSync(data, { filter: (f) => wanted.has(f.name) });
    for (const [name, bytes] of Object.entries(entries)) found.set(name, bytes);
  } else {
    for (const [name, bytes] of readTar(gunzipSync(data))) {
      if (wanted.has(name)) found.set(name, bytes);
    }
  }
  const out = new Map<string, Uint8Array>();
  for (const full of wanted) {
    const bytes = found.get(full);
    if (!bytes) throw new Error(`${asset.archive} does not contain ${full}`);
    out.set(full.slice(top.length + 1), bytes);
  }
  return out;
}

/** tmp file + rename inside the destination folder, so a reader never sees half a file. */
async function writeAtomic(file: string, bytes: Uint8Array | string, mode?: number): Promise<void> {
  // Dot-prefixed, so a leftover can never be mistaken for a shipped file.
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    await fs.writeFile(tmp, bytes, mode === undefined ? undefined : { mode });
    if (mode !== undefined) await fs.chmod(tmp, mode);
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

export async function vendorRipgrep(opts: VendorRipgrepOptions): Promise<VendoredBinary[]> {
  const assets = opts.assets ?? RIPGREP_ASSETS;
  const fetchArchive = opts.fetchArchive ?? defaultFetchArchive;
  const wanted = opts.targets;
  const selected = assets.filter((a) => wanted === undefined || wanted.includes(a.target));
  const results: VendoredBinary[] = [];

  for (const asset of selected) {
    const targetDir = path.join(opts.vendorDir, asset.target);
    const file = path.join(targetDir, asset.binary);
    const stamp = path.join(targetDir, '.archive-sha256');

    const recorded = await fs.readFile(stamp, 'utf8').catch(() => '');
    const present = async (f: string) => (await fs.stat(f).catch(() => null))?.isFile() === true;
    const shared = ['NOTICE.md', ...RIPGREP_LICENSE_FILES].map((n) => path.join(opts.vendorDir, n));
    // Up to date: the stamp matches and the binary, the licences and the notice are all in place.
    if (
      recorded.trim() === asset.sha256 &&
      (await present(file)) &&
      (await Promise.all(shared.map(present))).every(Boolean)
    ) {
      results.push({ target: asset.target, file, fetched: false });
      continue;
    }

    const url = `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${asset.archive}`;
    const data = await fetchArchive(url);
    const actual = sha256Hex(data);
    if (actual !== asset.sha256) {
      throw new Error(
        `sha256 mismatch for ${asset.archive}: expected ${asset.sha256}, got ${actual}`,
      );
    }
    const unpacked = await unpack(asset, data);

    await fs.mkdir(targetDir, { recursive: true });
    await writeAtomic(file, unpacked.get(asset.binary) as Uint8Array, 0o755);
    for (const licence of RIPGREP_LICENSE_FILES) {
      await writeAtomic(path.join(opts.vendorDir, licence), unpacked.get(licence) as Uint8Array);
    }
    await writeAtomic(path.join(opts.vendorDir, 'NOTICE.md'), NOTICE);
    await writeAtomic(stamp, `${asset.sha256}\n`);
    results.push({ target: asset.target, file, fetched: true });
  }
  return results;
}

const isMain = isMainModule(import.meta.url);

if (isMain) {
  const vendorDir = path.join(repoRoot, 'vendor', 'ripgrep');
  const host = process.argv.includes('--host');
  const target = hostTarget();
  if (host && !RIPGREP_ASSETS.some((a) => a.target === target)) {
    console.log(`no pinned ripgrep for ${target}: the server will use PATH or the builtin engine`);
  } else {
    const results = await vendorRipgrep({ vendorDir, targets: host ? [target] : undefined });
    for (const r of results) {
      const rel = path.relative(repoRoot, r.file);
      console.log(`${r.target}  ${r.fetched ? 'fetched' : 'up to date'}  ${rel}`);
    }
  }
}
