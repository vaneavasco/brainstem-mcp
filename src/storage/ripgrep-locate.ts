import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { PlatformPath } from 'node:path';
import pathPosix from 'node:path/posix';
import pathWin32 from 'node:path/win32';

/**
 * Finds a runnable ripgrep at server start: the binary bundled next to the server first, then
 * `rg` on PATH. Every candidate is run once (`--version`) before it is trusted. The module
 * never throws and never logs; the failure code of a bundled binary that exists but cannot run
 * is returned (`bundledError`, a short code, never a path) for the caller to report.
 */

export type RipgrepSource = 'bundled' | 'path';
export interface RipgrepLocation {
  path: string;
  source: RipgrepSource;
  version: string;
}
export interface RipgrepProbe {
  location: RipgrepLocation | null;
  /** Only when a bundled binary for this platform exists on disk and could not be used. */
  bundledError?: string;
}
export interface LocateRipgrepOptions {
  /** Folder holding `<platform>-<arch>/rg[.exe]`. Absent: no bundled candidate is tried. */
  vendorDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Resolves the stdout of `<file> --version`. */
  probe?: (file: string) => Promise<string>;
}

export const RIPGREP_PROBE_TIMEOUT_MS = 10_000;

const VERSION_LINE = /^ripgrep (\d+\.\d+\.\d+)/;

function pathModule(platform: NodeJS.Platform): PlatformPath {
  return platform === 'win32' ? pathWin32 : pathPosix;
}

export function bundledRipgrepCandidates(
  vendorDir: string,
  platform: NodeJS.Platform,
  arch: string,
): string[] {
  const mod = pathModule(platform);
  const name = platform === 'win32' ? 'rg.exe' : 'rg';
  const out = [mod.join(vendorDir, `${platform}-${arch}`, name)];
  if (platform === 'win32' && arch === 'arm64') {
    out.push(mod.join(vendorDir, 'win32-x64', name));
  }
  return out;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

export async function resolveOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const win = platform === 'win32';
  const mod = pathModule(platform);
  let raw: string | undefined;
  if (win) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
    raw = key === undefined ? undefined : env[key];
  } else {
    raw = env.PATH;
  }
  if (!raw) return null;
  const name = win ? `${command}.exe` : command;
  for (let dir of raw.split(win ? ';' : ':')) {
    if (win && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1);
    }
    if (dir === '' || !mod.isAbsolute(dir)) continue;
    const file = mod.join(dir, name);
    if (!(await isFile(file))) continue;
    if (!win) {
      try {
        await fs.access(file, fs.constants.X_OK);
      } catch {
        continue;
      }
    }
    return file;
  }
  return null;
}

function defaultProbe(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      ['--version'],
      { timeout: RIPGREP_PROBE_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
  });
}

function failureCode(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'unknown';
  const e = err as { killed?: unknown; code?: unknown; signal?: unknown };
  if (e.killed === true) return 'timeout';
  if (typeof e.code === 'string' && e.code !== '') return e.code;
  if (typeof e.code === 'number') return `exit-${e.code}`;
  if (typeof e.signal === 'string' && e.signal !== '') return `signal-${e.signal}`;
  return 'unknown';
}

/** The version when `file` runs and answers like ripgrep, else the failure code. */
async function tryProbe(
  probe: (file: string) => Promise<string>,
  file: string,
): Promise<{ version: string } | { code: string }> {
  try {
    const match = VERSION_LINE.exec(await probe(file));
    return match?.[1] ? { version: match[1] } : { code: 'unexpected-output' };
  } catch (err) {
    return { code: failureCode(err) };
  }
}

async function restoreExecuteBit(file: string): Promise<void> {
  try {
    const { mode } = await fs.stat(file);
    if ((mode & 0o111) === 0) await fs.chmod(file, (mode & 0o7777) | 0o755);
  } catch {
    // Read-only media or not ours to change: the probe reports whether it still runs.
  }
}

export async function locateRipgrep(opts: LocateRipgrepOptions = {}): Promise<RipgrepProbe> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const probe = opts.probe ?? defaultProbe;
  let bundledError: string | undefined;
  const result = (location: RipgrepLocation | null): RipgrepProbe =>
    bundledError === undefined ? { location } : { location, bundledError };

  try {
    if (opts.vendorDir !== undefined) {
      for (const candidate of bundledRipgrepCandidates(opts.vendorDir, platform, arch)) {
        if (!(await isFile(candidate))) continue;
        if (platform !== 'win32') await restoreExecuteBit(candidate);
        const res = await tryProbe(probe, candidate);
        if ('version' in res) {
          return result({ path: candidate, source: 'bundled', version: res.version });
        }
        bundledError ??= res.code;
      }
    }
    const onPath = await resolveOnPath('rg', env, platform);
    if (onPath !== null) {
      const res = await tryProbe(probe, onPath);
      if ('version' in res) return result({ path: onPath, source: 'path', version: res.version });
    }
  } catch {
    // Never throws: whatever went wrong, there is simply no usable ripgrep.
  }
  return result(null);
}
