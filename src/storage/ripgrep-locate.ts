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
 *
 * The whole search shares ONE deadline (`RIPGREP_PROBE_TIMEOUT_MS`): the locator races each probe
 * against its own timer and never waits for a child to exit. A bundled binary that uses up the
 * whole budget therefore means no `PATH` probe and the builtin engine; startup is never held
 * longer than the budget, whatever a candidate does with SIGTERM.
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
  /**
   * Only when a file named `rg` was found on PATH and could not be used (a short code, never a
   * path).
   */
  pathError?: string;
}
export interface LocateRipgrepOptions {
  /** Folder holding `<platform>-<arch>/rg[.exe]`. Absent: no bundled candidate is tried. */
  vendorDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Resolves the stdout of `<file> --version`; may ignore `timeoutMs`. */
  probe?: (file: string, timeoutMs: number, signal: AbortSignal) => Promise<string>;
  /** The budget for the whole search, default `RIPGREP_PROBE_TIMEOUT_MS`. */
  timeoutMs?: number;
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

/**
 * Whether a PATH entry may be searched. On Windows only a fully qualified one: a drive letter and
 * a separator (`C:\x`, `C:/x`) or a UNC root. A rooted entry without a drive (`\tools`) passes
 * `isAbsolute` but means "this drive" to whichever process resolves it, so the file probed and
 * the file later run (with the vault as working directory) could differ.
 */
export function isUsablePathEntry(dir: string, platform: NodeJS.Platform): boolean {
  if (dir === '') return false;
  if (platform !== 'win32') return pathPosix.isAbsolute(dir);
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]+[^\\/])/.test(dir);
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
    if (!isUsablePathEntry(dir, platform)) continue;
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

function defaultProbe(file: string, timeoutMs: number, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      ['--version'],
      { timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true, signal },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
    // The locator aborts when the deadline passes. execFile kills the child; this also lets go of
    // it, so neither the child nor its pipes can hold the process or the event loop.
    signal.addEventListener(
      'abort',
      () => {
        child.kill('SIGKILL');
        child.unref();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      },
      { once: true },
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

const TIMED_OUT = Symbol('timed out');

/** The version when `file` runs and answers like ripgrep, else the failure code. */
async function tryProbe(
  probe: (file: string, timeoutMs: number, signal: AbortSignal) => Promise<string>,
  file: string,
  deadline: number,
): Promise<{ version: string } | { code: string }> {
  const remaining = Math.max(0, deadline - Date.now());
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const pending = probe(file, remaining, controller.signal);
    pending.catch(() => {});
    const out = await Promise.race([
      pending,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), remaining);
      }),
    ]);
    if (out === TIMED_OUT) {
      controller.abort();
      return { code: 'timeout' };
    }
    const match = VERSION_LINE.exec(out);
    return match?.[1] ? { version: match[1] } : { code: 'unexpected-output' };
  } catch (err) {
    return { code: failureCode(err) };
  } finally {
    clearTimeout(timer);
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

/** The log line for a bundled ripgrep that could not be run; a timeout never reaches PATH. */
export function bundledRipgrepWarning(reason: string): string {
  return reason === 'timeout'
    ? 'the bundled ripgrep did not answer in time; regex search uses the built-in engine'
    : 'the bundled ripgrep could not be run; trying PATH, then the built-in engine';
}

/** The log line for an `rg` found on PATH that could not be run. */
export function pathRipgrepWarning(): string {
  return 'an rg found on PATH could not be run; regex search uses the built-in engine';
}

export async function locateRipgrep(opts: LocateRipgrepOptions = {}): Promise<RipgrepProbe> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const probe = opts.probe ?? defaultProbe;
  const deadline = Date.now() + (opts.timeoutMs ?? RIPGREP_PROBE_TIMEOUT_MS);
  let bundledError: string | undefined;
  let pathError: string | undefined;
  const result = (location: RipgrepLocation | null): RipgrepProbe => ({
    location,
    ...(bundledError === undefined ? {} : { bundledError }),
    ...(pathError === undefined ? {} : { pathError }),
  });

  try {
    if (opts.vendorDir !== undefined) {
      for (const candidate of bundledRipgrepCandidates(opts.vendorDir, platform, arch)) {
        if (!(await isFile(candidate))) continue;
        if (platform !== 'win32') await restoreExecuteBit(candidate);
        const res = await tryProbe(probe, candidate, deadline);
        if ('version' in res) {
          // A result has a bundled location or a bundled error, never both.
          bundledError = undefined;
          return result({ path: candidate, source: 'bundled', version: res.version });
        }
        bundledError ??= res.code;
        // The budget is spent (a timeout is the only way a probe uses it up): try nothing more.
        if (res.code === 'timeout' || Date.now() >= deadline) return result(null);
      }
    }
    const onPath = await resolveOnPath('rg', env, platform);
    if (onPath !== null) {
      const res = await tryProbe(probe, onPath, deadline);
      if ('version' in res) return result({ path: onPath, source: 'path', version: res.version });
      pathError = res.code;
    }
  } catch {
    // Never throws: whatever went wrong, there is simply no usable ripgrep.
  }
  return result(null);
}
