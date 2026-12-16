import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { locateRipgrep, type RipgrepProbe } from '../storage/ripgrep-locate.ts';

/**
 * `./brainstem stdio` on a source checkout: when no ripgrep is found (the folder `vendor/ripgrep`,
 * then PATH), fetch this machine's pinned release into `vendor/ripgrep/` before the server starts,
 * so a search does not fall to the slow builtin engine. The download, the SHA-256 check (before
 * anything is unpacked) and the unpacking are `vendorRipgrep` of `scripts/ripgrep-vendor.ts` —
 * there is no second download path here. That script is loaded at run time, not imported: the
 * Docker image copies only `src/`, and the Claude Desktop bundle (which ships ripgrep) never
 * reaches this module; where the script is absent the answer is `'skipped'`.
 *
 * Nothing is written to stdout (it carries the MCP protocol): progress goes to `warn`, one line
 * when a fetch starts and one when it ends. A failure never stops the server; it leaves
 * `vendor/ripgrep/.fetch-failed` holding the time, and no new attempt is made for 24 hours.
 */

export type EnsureRipgrepResult = 'present' | 'fetched' | 'skipped' | 'failed';

export const FETCH_OPT_OUT_VAR = 'BRAINSTEM_NO_RIPGREP_FETCH';
export const FETCH_FAILED_MARKER = '.fetch-failed';
const RETRY_AFTER_MS = 24 * 3_600_000;
const FETCH_TIMEOUT_MS = 10_000;

/** The slice of `scripts/ripgrep-vendor.ts` this module uses. */
interface VendorScript {
  RIPGREP_VERSION: string;
  RIPGREP_ASSETS: readonly unknown[];
  hostTarget(): string;
  vendorRipgrep(opts: {
    vendorDir: string;
    targets: string[];
    assets?: readonly unknown[];
    fetchArchive: (url: string) => Promise<Uint8Array>;
  }): Promise<unknown[]>;
}

export interface EnsureRipgrepDeps {
  /** `<checkout>/vendor/ripgrep`. */
  vendorDir: string;
  env: NodeJS.ProcessEnv;
  /** Writes one line to stderr. */
  warn(line: string): void;
  now(): number;
  /** Default: `locateRipgrep({ vendorDir })`. */
  locate?: () => Promise<RipgrepProbe>;
  /** One attempt, no retry. Default: global fetch. */
  fetchArchive?: (url: string) => Promise<Uint8Array>;
  /** Default: the pinned assets of the script (tests pass fixtures). */
  assets?: readonly unknown[];
  /** Absolute path of `scripts/ripgrep-vendor.ts`; default: next to `src/` of this checkout. */
  vendorScript?: string;
  /** The whole attempt, default 10 s. */
  timeoutMs?: number;
}

async function fetchOnce(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (res.status !== 200) throw new Error(`answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** When the last attempt failed, or null (no marker, or one that cannot be read as a time). */
export async function readFetchFailure(vendorDir: string): Promise<Date | null> {
  try {
    const at = new Date(
      (await fs.readFile(path.join(vendorDir, FETCH_FAILED_MARKER), 'utf8')).trim(),
    );
    return Number.isNaN(at.getTime()) ? null : at;
  } catch {
    return null;
  }
}

function reasonOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  // A file-system error is reported by its code only (it can carry an absolute path).
  return typeof code === 'string' && code !== '' ? code : message.split('\n')[0] || 'error';
}

export async function ensureHostRipgrep(deps: EnsureRipgrepDeps): Promise<EnsureRipgrepResult> {
  const { vendorDir, warn } = deps;
  const locate = deps.locate ?? (() => locateRipgrep({ vendorDir, env: deps.env }));
  const found = await locate();
  if (found.location) return 'present';
  if (deps.env[FETCH_OPT_OUT_VAR] === '1') return 'skipped';
  if (found.bundledError) {
    // A binary is there but does not run: a download would change nothing (`doctor` says the same).
    warn(
      `brainstem: the ripgrep in vendor/ could not be run (${found.bundledError}); leaving it as it is`,
    );
    return 'skipped';
  }

  const script =
    deps.vendorScript ?? path.join(import.meta.dirname, '..', '..', 'scripts', 'ripgrep-vendor.ts');
  if (!existsSync(script)) return 'skipped';

  const failedAt = await readFetchFailure(vendorDir);
  // A marker dated in the future (clock skew, a hand edit) counts as expired.
  const age = failedAt ? deps.now() - failedAt.getTime() : null;
  if (age !== null && age >= 0 && age < RETRY_AFTER_MS) return 'skipped';

  const marker = path.join(vendorDir, FETCH_FAILED_MARKER);
  const fail = async (reason: string): Promise<'failed'> => {
    warn(`brainstem: could not fetch ripgrep (${reason}); searching with the built-in engine`);
    try {
      await fs.mkdir(vendorDir, { recursive: true });
      await fs.writeFile(marker, `${new Date(deps.now()).toISOString()}\n`);
    } catch {
      // The marker only spares a retry; the server starts either way.
    }
    return 'failed';
  };

  let vendor: VendorScript;
  try {
    vendor = (await import(pathToFileURL(script).href)) as VendorScript;
  } catch (err) {
    return fail(reasonOf(err));
  }

  const target = vendor.hostTarget();
  const assets = deps.assets ?? vendor.RIPGREP_ASSETS;
  if (!assets.some((a) => (a as { target?: string }).target === target)) {
    return fail(`no pinned ripgrep for ${target}`);
  }

  warn(
    `brainstem: fetching ripgrep ${vendor.RIPGREP_VERSION} for ${target} (one-time, up to 10 s)`,
  );
  const download = deps.fetchArchive ?? fetchOnce;
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('timed out'));
    }, deps.timeoutMs ?? FETCH_TIMEOUT_MS);
  });
  try {
    await Promise.race([
      vendor.vendorRipgrep({
        vendorDir,
        targets: [target],
        assets,
        // A download that finishes after the deadline is dropped before it reaches the hash check
        // and the unpacking, so a late answer writes nothing.
        fetchArchive: async (url) => {
          const bytes = await download(url);
          if (timedOut) throw new Error('timed out');
          return bytes;
        },
      }),
      deadline,
    ]);
  } catch (err) {
    return fail(reasonOf(err));
  } finally {
    clearTimeout(timer);
  }
  try {
    await fs.rm(marker, { force: true });
  } catch {
    // A marker that cannot be removed (antivirus, a lock) must not turn a fetched ripgrep into a
    // failure; it only spares a retry, and the binary is found first on the next start.
  }
  warn(`brainstem: ripgrep ${vendor.RIPGREP_VERSION} ready in vendor/ripgrep/${target}`);
  return 'fetched';
}

/**
 * What the `stdio` action calls: `ensureHostRipgrep`, but whatever happens the server still
 * starts. A throw becomes one stderr line (never stdout) and `'failed'`.
 */
export async function tryEnsureHostRipgrep(
  deps: EnsureRipgrepDeps,
  ensure: (d: EnsureRipgrepDeps) => Promise<EnsureRipgrepResult> = ensureHostRipgrep,
): Promise<EnsureRipgrepResult> {
  try {
    return await ensure(deps);
  } catch (err) {
    deps.warn(`brainstem: the ripgrep fetch stopped (${reasonOf(err)}); starting anyway`);
    return 'failed';
  }
}
