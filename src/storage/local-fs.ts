import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  type Dirent,
  promises as fs,
  realpath as realpathCallback,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import picomatch from 'picomatch';
import { sha256hex } from '../auth/hash.ts';
import { compileSafeSearch, type SafeSearchMatcher } from '../vault/safe-regex.ts';
import { FolderWatcher } from './folder-watch.ts';
import {
  applyFrontmatterUpdate,
  joinFrontmatter,
  mergeFrontmatter,
  splitFrontmatter,
} from './frontmatter.ts';
import {
  assertBatchSize,
  assertWithinSize,
  BINARY_MIME_ALLOWLIST,
  clampMatchText,
  extensionAllowedFor,
  LIST_STAT_CONCURRENCY,
  MAX_BINARY_BYTES,
  MAX_SEARCH_PATHS,
  MAX_SEARCH_PATTERN_CHARS,
  MAX_SEARCH_RESULTS,
  MAX_SEARCH_SCAN,
  SEARCH_COUNT_READ_CONCURRENCY,
} from './limits.ts';
import {
  baseName,
  isMarkdownPath,
  isPolicyForbidden,
  isReservedName,
  normalizedOrRaw,
  normalizeVaultPath,
  parentDir,
  RESERVED_DIR,
  TRASH_DIR,
} from './path-policy.ts';
import { locateRipgrep, resolveOnPath } from './ripgrep-locate.ts';
import { applyTextPatches, unifiedDiff } from './text-diff.ts';
import {
  type BatchReadResult,
  type BatchResult,
  type Caps,
  type ChangeEvent,
  type EditResult,
  type Entry,
  type FmUpdate,
  failedEntryMessage,
  type ListOpts,
  type Match,
  type MutateOpts,
  type Note,
  type SearchOpts,
  type StorageAdapter,
  type TextPatch,
  type Unsubscribe,
  VaultError,
  type WatchStats,
  type WriteOpts,
} from './types.ts';
import { assertExpectedHash } from './write-gate.ts';

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
/** `fs.realpath.native`, kept as a separate value only so tests can fake it. Both this and
 *  `fs.promises.realpath` are the native call (Node 24); on Windows and macOS it asks the OS for
 *  the true on-disk spelling of a path, so it can tell a caller-supplied case from the real one. */
const defaultRealpathNative = promisify(realpathCallback.native);

export interface LocalFSOptions {
  ripgrepPath?: string | null;
  watchPollMs?: number | null;
  /** Events mode: delay of the watcher's retry timer (`FolderWatcher`'s `retryMs`). Default
   *  `WATCH_RETRY_MS`; for tests. */
  watchRetryMs?: number;
  /** Cap for `writeBinary`. Defaults to `MAX_BINARY_BYTES`; text writes are unaffected. */
  maxBinaryBytes?: number;
  /** Forces whether the vault's filesystem folds letter case, instead of the one-time detection
   *  `LocalFSAdapter.create` does by default. For tests only: it lets the case-mismatch check be
   *  exercised on a case-sensitive CI runner (together with `realpathNative`). */
  caseInsensitive?: boolean;
  /** Replaces the `fs.realpath.native` call the case-mismatch check makes to learn a path's true
   *  on-disk spelling. For tests only, together with `caseInsensitive: true`. */
  realpathNative?: (absPath: string) => Promise<string>;
  /** Replaces the stat that learns a folder's identity (device + file number) for the check that
   *  recognises the reserved folder under another name. `null` means no identity. For tests
   *  only. */
  identityOf?: (absPath: string) => Promise<FileIdentity | null>;
  /** Replaces the folder listing (`fs.readdir`) the short-name check compares a typed component
   *  against. For tests only: it lets a disk that hides short names from its listings be faked. */
  listNames?: (absDir: string) => Promise<string[]>;
}

/** All a reader on another thread needs to read the vault exactly as this adapter does: the
 *  vault's real path and whether its disk folds letter case (see `LocalFSAdapter.readSpec`). */
export interface ReadSpec {
  root: string;
  caseInsensitive: boolean;
}

/** What makes two paths the same folder on disk. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/** Device + file number from a stat; `null` when the stat fails. */
async function defaultIdentityOf(absPath: string): Promise<FileIdentity | null> {
  try {
    const st = await fs.stat(absPath, { bigint: true });
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/** ripgrep is only ever started by absolute path: on Windows a bare name is looked up in the
 *  current directory (the vault root) before PATH, so a vault could carry its own `rg.exe`.
 *  `undefined` looks for one on PATH, a bare name is resolved against PATH here, and an
 *  absolute path or `null` stands as given. */
async function resolveRipgrepOption(option: string | null | undefined): Promise<string | null> {
  if (option === undefined) return (await locateRipgrep()).location?.path ?? null;
  if (option === null) return option;
  // `path.resolve` is a no-op for a fully qualified path; it pins a drive-less rooted one
  // (`\tools\rg.exe` on Windows) to the server's own drive instead of the child's.
  if (path.isAbsolute(option)) return path.resolve(option);
  return resolveOnPath(option, process.env, process.platform);
}

/** Flips every letter's case; `null` when `name` has no letter to flip (nothing to compare). */
function flipCase(name: string): string | null {
  if (!/[a-zA-Z]/.test(name)) return null;
  const flipped = [...name]
    .map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase()))
    .join('');
  return flipped === name ? null : flipped;
}

/**
 * Detects, once, and without writing anything (a read-only vault must stay read-only), whether
 * the filesystem holding the vault folds letter case. Stats a case-flipped spelling of a name
 * already known to exist and compares dev+ino with the original: the same file both times means
 * the OS folded the case. Tries the vault root's own last segment first, then — a root name
 * with no letter to flip, e.g. a hash or a number — the first directory entry that has one.
 * Undecidable (no letter anywhere, or the stat failed for an unrelated reason) assumes
 * case-insensitive on win32/darwin and case-sensitive elsewhere, the same default the real
 * end-to-end proof (the macOS/Windows CI legs) then either confirms or corrects.
 */
async function detectCaseInsensitive(root: string): Promise<boolean> {
  const probe = async (dir: string, name: string): Promise<boolean | null> => {
    const flipped = flipCase(name);
    if (flipped === null) return null;
    try {
      const [original, candidate] = await Promise.all([
        fs.stat(path.join(dir, name)),
        fs.stat(path.join(dir, flipped)),
      ]);
      return original.dev === candidate.dev && original.ino === candidate.ino;
    } catch {
      return null; // the flipped spelling doesn't exist (or another race) — not decidable this way
    }
  };
  const rootResult = await probe(path.dirname(root), path.basename(root));
  if (rootResult !== null) return rootResult;
  try {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      const result = await probe(root, entry.name);
      if (result !== null) return result;
    }
  } catch {
    // unreadable root — fall through to the platform default below
  }
  return process.platform === 'win32' || process.platform === 'darwin';
}

export type CaseComparison = 'exact' | 'case-only' | 'other';

/**
 * Compares a requested path spelling against what `fs.realpath.native` says is really on disk,
 * after folding both through Unicode NFC — so a precomposed and a combining form of the very same
 * name are never reported as a difference (macOS commonly stores the combining form, "e" +
 * U+0301 rather than "é", regardless of which one the caller typed or the filesystem returns).
 * What remains is either the exact same spelling ('exact'), a difference that disappears once
 * both sides are lower-cased ('case-only'), or something else entirely ('other') — most likely a
 * symlink resolving elsewhere, which the case check leaves alone, exactly as it does today.
 */
export function compareCaseSpelling(want: string, real: string): CaseComparison {
  const wantNFC = want.normalize('NFC');
  const realNFC = real.normalize('NFC');
  if (wantNFC === realNFC) return 'exact';
  return wantNFC.toLowerCase() === realNFC.toLowerCase() ? 'case-only' : 'other';
}

function requireFilePath(input: unknown): string {
  const p = normalizeVaultPath(input);
  if (p === '')
    throw new VaultError('INVALID_PATH', 'A file path is required (got the vault root).');
  return p;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT'
  );
}

function isEnotdir(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOTDIR'
  );
}

/** A folder that exists but may not be read (permissions, a locked or offline placeholder). */
function isUnreadableFolderError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
  return code === 'EACCES' || code === 'EPERM';
}

/** Windows can report any of these for a rename into (or over) a directory another program (a
 *  sync client, an antivirus scan) still holds a handle inside: none of them mean the rename is
 *  wrong, only that it needs a moment. (The vault watcher holds no handle below the vault folder
 *  there: its folders share one OS watch on the vault folder.) Named platform-neutrally because
 *  nothing here is Windows-specific, even though only Windows is expected to ever actually hit
 *  it. */
function isRetryableRenameError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

const RENAME_RETRY_ATTEMPTS = 5;
const RENAME_RETRY_DELAY_MS = 40;

/** `fs.rename`, retried with a short backoff on `isRetryableRenameError` — the same rename, tried
 *  again instead of failing the caller's whole request over what is usually a held handle letting
 *  go within milliseconds. Any other error, or the last attempt, is thrown as-is. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= RENAME_RETRY_ATTEMPTS || !isRetryableRenameError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAY_MS * attempt));
    }
  }
}

/** Every file under `dir`, relative path → SHA-256 of its bytes. */
async function collectFileHashes(dir: string, base = dir): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [rel, hash] of await collectFileHashes(abs, base)) out.set(rel, hash);
    } else if (entry.isFile()) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(abs)) hash.update(chunk as Buffer);
      out.set(path.relative(base, abs), hash.digest('hex'));
    }
  }
  return out;
}

/** True when every file under `fromDir` has a same-named file with the same bytes under `toDir`:
 *  the "verify" of "copy everything, verify, then remove". Bytes, not sizes: this stands between
 *  a note and its deletion, and a same-sized wrong copy is exactly what a size check misses. */
async function verifyRecursiveCopy(fromDir: string, toDir: string): Promise<boolean> {
  const [source, copy] = await Promise.all([collectFileHashes(fromDir), collectFileHashes(toDir)]);
  if (source.size !== copy.size) return false;
  for (const [rel, hash] of source) {
    if (copy.get(rel) !== hash) return false;
  }
  return true;
}

/**
 * Fallback for a folder rename that `renameWithRetry` still could not complete (a handle held
 * open longer than the whole retry window): copies the tree instead of moving it, verifies the
 * copy, and only then removes the original — never the other order, so a copy that turns out
 * incomplete never costs the original data. Thrown errors leave the original untouched; a partial
 * copy at `toAbs` is cleaned up before throwing.
 */
async function copyThenRemoveDir(fromAbs: string, toAbs: string): Promise<void> {
  try {
    await fs.cp(fromAbs, toAbs, { recursive: true, errorOnExist: true });
    if (!(await verifyRecursiveCopy(fromAbs, toAbs))) {
      throw new Error('copy could not be verified against the original');
    }
  } catch (error) {
    await fs.rm(toAbs, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await fs.rm(fromAbs, { recursive: true, force: true });
}

/**
 * A note whose leading `---` block failed to parse must not be "updated": `read()` exposes it
 * body-only, so writing `joinFrontmatter(newKeys, body)` would prepend a second block and bury
 * the broken one. Refuse with the parse error so the caller fixes the block first.
 */
function assertUsableFrontmatter(p: string, note: Note): void {
  if (note.frontmatterError !== undefined) {
    throw new VaultError(
      'INVALID_INPUT',
      `${p} has frontmatter that is not usable — ${note.frontmatterError} Fix the block with vault_edit or vault_write before changing keys.`,
    );
  }
}

/** What `prepareSearch` resolved for one search or count pass. */
interface PreparedSearch {
  regex: boolean;
  prefix: string;
  caseSensitive: boolean;
  /** The caller's `paths`, filtered; undefined when the folder is walked. */
  paths: string[] | undefined;
  /** The builtin engine's compiled regex; null for a literal search or with ripgrep. */
  matcher: SafeSearchMatcher | null;
}

export class LocalFSAdapter implements StorageAdapter {
  private static readonly TEXT_EXTENSIONS = new Set([
    '.md',
    '.markdown',
    '.txt',
    '.canvas',
    '.json',
    '.csv',
    // Obsidian Bases. Read/write/search/list as plain text only — the query syntax changed
    // incompatibly twice in 2025, so this server never parses or evaluates it.
    '.base',
  ]);

  readonly root: string;
  /** True when the filesystem holding the vault folds letter case (detected once at `create`, or
   *  forced by `LocalFSOptions.caseInsensitive` for tests) — a vault path is exact on every
   *  platform, so this gates the extra check that enforces it; zero cost when false. */
  readonly caseInsensitive: boolean;
  private readonly rg: string | null;
  private readonly watchPollMs: number | null;
  /** Set once by `create`. */
  private watchRetryMs: number | undefined;
  private watcher: FolderWatcher | null = null;
  private readonly maxBinaryBytes: number;
  private readonly realpathNative: (absPath: string) => Promise<string>;
  private readonly identityOf: (absPath: string) => Promise<FileIdentity | null>;
  private readonly listNames: (absDir: string) => Promise<string[]>;
  /** Set by `create` when a test replaced one of the seams above: another thread could not
   *  read the way this object does, so `readSpec` answers null. */
  private seamed = false;

  private constructor(
    root: string,
    rg: string | null,
    watchPollMs: number | null,
    maxBinaryBytes: number,
    caseInsensitive: boolean,
    realpathNative: (absPath: string) => Promise<string>,
    identityOf: (absPath: string) => Promise<FileIdentity | null>,
    listNames: (absDir: string) => Promise<string[]>,
  ) {
    this.root = root;
    this.rg = rg;
    this.watchPollMs = watchPollMs;
    this.maxBinaryBytes = maxBinaryBytes;
    this.caseInsensitive = caseInsensitive;
    this.realpathNative = realpathNative;
    this.identityOf = identityOf;
    this.listNames = listNames;
  }

  static async create(rootDir: string, opts: LocalFSOptions = {}): Promise<LocalFSAdapter> {
    await fs.mkdir(rootDir, { recursive: true });
    const root = await fs.realpath(rootDir);
    const rg = await resolveRipgrepOption(opts.ripgrepPath);
    const caseInsensitive = opts.caseInsensitive ?? (await detectCaseInsensitive(root));
    const adapter = new LocalFSAdapter(
      root,
      rg,
      opts.watchPollMs ?? null,
      opts.maxBinaryBytes ?? MAX_BINARY_BYTES,
      caseInsensitive,
      opts.realpathNative ?? defaultRealpathNative,
      opts.identityOf ?? defaultIdentityOf,
      opts.listNames ?? ((absDir) => fs.readdir(absDir)),
    );
    adapter.watchRetryMs = opts.watchRetryMs;
    adapter.seamed =
      opts.realpathNative !== undefined ||
      opts.identityOf !== undefined ||
      opts.listNames !== undefined;
    return adapter;
  }

  /**
   * An adapter for reading only, built from another adapter's `readSpec()` (the index's worker
   * threads, `src/vault/index-worker.ts`): the root is already the real path, so nothing is
   * created, probed or looked up — no `mkdir`, no case probe, no ripgrep. Every read passes the
   * same checks (`assertInsideRoot`: the reserved folder, hidden folders, links, short names) as
   * on the adapter the spec came from.
   */
  static forReading(spec: ReadSpec): LocalFSAdapter {
    return new LocalFSAdapter(
      spec.root,
      null,
      null,
      MAX_BINARY_BYTES,
      spec.caseInsensitive,
      defaultRealpathNative,
      defaultIdentityOf,
      (absDir) => fs.readdir(absDir),
    );
  }

  /** What `forReading` needs to read this vault the way this adapter does; null when that cannot
   *  be promised: a seam was injected (`LocalFSOptions.realpathNative`, `identityOf`,
   *  `listNames`), or this object is not a plain `LocalFSAdapter` (a subclass, or an object made
   *  from one, whose reads may differ). */
  readSpec(): ReadSpec | null {
    if (this.seamed || Object.getPrototypeOf(this) !== LocalFSAdapter.prototype) return null;
    return { root: this.root, caseInsensitive: this.caseInsensitive };
  }

  capabilities(): Caps {
    return { atomicWrites: true, nativeSearch: this.rg !== null, watch: true, revisions: false };
  }

  // ---- path resolution -------------------------------------------------

  protected abs(vaultPath: string): string {
    return vaultPath === '' ? this.root : path.join(this.root, ...vaultPath.split('/'));
  }

  protected rel(absPath: string): string {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  /**
   * Resolves symlinks of the deepest existing ancestor and asserts it stays inside the vault root.
   *
   * Accepted TOCTOU window: this is a check, not a lock. Between this check and the subsequent
   * mkdir/writeFile/rename, a directory in the path could in principle be swapped for a symlink
   * and redirect the write outside the root. In this single-user local-vault threat model (no
   * concurrent untrusted writers to the filesystem itself) that window is not considered
   * exploitable; revisit with real locking if this adapter is ever used multi-tenant on a shared
   * filesystem.
   */
  protected async assertInsideRoot(
    absPath: string,
    opts: { allowTrash?: boolean } = {},
  ): Promise<void> {
    await this.assertNoUnlistedAlias(absPath);
    let probe = absPath;
    // realpath OPENS what it resolves on macOS: on a FIFO it never returns (measured: the suite
    // hung there for hours, on the very test that guards reads against FIFOs — a guard that runs
    // after this check). A leaf that is neither a folder nor a symlink cannot change where the
    // path leads, so only its parent is resolved; the leaf's own name is appended unchanged.
    // `tail` holds the components below `probe` that are not resolved: the unresolved leaf, then
    // (as the loop climbs past a missing folder) each component that does not exist yet. They are
    // joined back onto the real prefix, so the checks judge the WHOLE path, not just what exists.
    const tail: string[] = [];
    try {
      const probed = await fs.lstat(absPath);
      if (!probed.isDirectory() && !probed.isSymbolicLink()) {
        tail.push(path.basename(absPath));
        probe = path.dirname(absPath);
      }
    } catch {
      /* missing, or unreadable: the loop below says which */
    }
    for (;;) {
      try {
        const real = await fs.realpath(probe);
        const resolved = tail.length === 0 ? real : path.join(real, ...tail);
        if (resolved !== this.root && !resolved.startsWith(this.root + path.sep)) {
          throw new VaultError('INVALID_PATH', 'Path resolves outside the vault root.');
        }
        // A link that leads to the vault root cannot be a path: the walkers and the search glob
        // judge names relative to the typed base, and would show the root's reserved folder.
        if (resolved === this.root && absPath !== this.root) {
          throw new VaultError('INVALID_PATH', 'Path leads to a location that is not accessible.');
        }
        if (isPolicyForbidden(this.rel(resolved), opts)) {
          throw new VaultError('INVALID_PATH', 'Path leads to a location that is not accessible.');
        }
        await this.assertNotReservedByIdentity(resolved);
        // The same rule on where the path really leads: a link whose target is a short name.
        if (resolved !== absPath) await this.assertNoUnlistedAlias(resolved);
        return;
      } catch (error) {
        if (error instanceof VaultError) throw error;
        if (!isEnoent(error)) throw new VaultError('IO', 'Could not resolve path.');
        const parent = path.dirname(probe);
        if (parent === probe) throw new VaultError('IO', 'Could not resolve vault root.');
        tail.unshift(path.basename(probe));
        probe = parent;
      }
    }
  }

  /** A short name (Windows 8.3, `NAME~1`) opens an entry but is not in its folder's listing, which
   *  shows only the long name. A component of the typed path that has the shape, exists, and is
   *  not listed is such an alias and is refused, the last component included. Only `lstat` is
   *  used on the entry (no open: a FIFO or an online-only file is not touched). A listing that
   *  fails is not a pass: the entry exists, so what it is called cannot be verified, and the
   *  safe reading is "not listed". Paths without a `~digit` component cost nothing.
   *
   *  The folder is read on every call, on purpose: a remembered listing was tried and let a short
   *  name that took over a previously listed name through for as long as the folder's time did
   *  not move. The cost is one folder listing per short-name-shaped component per call (measured:
   *  3.7 ms in a folder of 10,002 files; an index build over 10,000 such notes in one folder
   *  41.9 s instead of 2.6 s), and nothing for any other path. */
  private async assertNoUnlistedAlias(absPath: string): Promise<void> {
    const parts = this.rel(absPath).split('/');
    for (let i = 0; i < parts.length; i++) {
      // A host that strips trailing dots and spaces opens `NAME~1.....` as `NAME~1`, so the
      // shape is judged without them.
      const name = (parts[i] as string).replace(/[. ]+$/, '');
      if (name.length > 12 || !/~\d/.test(name)) continue;
      const dir = path.join(this.root, ...parts.slice(0, i));
      try {
        await fs.lstat(path.join(dir, parts[i] as string));
      } catch (error) {
        // Only "there is nothing of that name" means "not an alias". An entry that cannot be
        // examined (no permission, I/O error) is not a pass.
        if (isEnoent(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
        throw new VaultError('IO', 'Could not resolve path.');
      }
      const fold = (n: string) => n.normalize('NFC').toLowerCase();
      let listed = false;
      try {
        const wanted = fold(parts[i] as string); // as typed: stricter than the stripped form
        listed = (await this.listNames(dir)).some((n) => fold(n) === wanted);
      } catch {
        listed = false;
      }
      if (!listed) {
        throw new VaultError('INVALID_PATH', 'Path leads to a location that is not accessible.');
      }
    }
  }

  /** The reserved folder under a name no spelling rule can know (a Windows short name seen from
   *  a Linux process over that disk): the first folder of the real path is compared with
   *  `_brainstem` by device + file number. Either one without an identity means no refusal, and
   *  so does a root that has the reserved folder's own identity (see below), and
   *  so does a file number of 0: some network and FUSE filesystems report 0 for everything, and
   *  comparing those would refuse every folder. */
  private async assertNotReservedByIdentity(resolved: string): Promise<void> {
    const first = this.rel(resolved).split('/')[0] ?? '';
    if (first === '') return;
    const [candidate, reserved, rootId] = await Promise.all([
      this.identityOf(path.join(this.root, first)),
      this.identityOf(path.join(this.root, RESERVED_DIR)),
      this.identityOf(this.root),
    ]);
    if (!candidate || !reserved || candidate.ino === 0n || reserved.ino === 0n) return;
    // The vault root and its reserved folder cannot be one folder: when the disk says so, it does
    // not tell folders apart (one number for all), and comparing would refuse the whole vault.
    if (rootId && rootId.dev === reserved.dev && rootId.ino === reserved.ino) return;
    if (candidate.dev === reserved.dev && candidate.ino === reserved.ino) {
      throw new VaultError('INVALID_PATH', 'Path leads to a location that is not accessible.');
    }
  }

  /** `mkdir -p`, with a failure reported by the vault-relative path only: the system's own
   *  message names the vault's location on disk. */
  private async mkdirOrIO(dirAbs: string): Promise<void> {
    try {
      await fs.mkdir(dirAbs, { recursive: true });
    } catch {
      throw new VaultError('IO', `Could not create folder ${this.rel(dirAbs)}.`);
    }
  }

  protected async statOrNull(absPath: string): Promise<Stats | null> {
    try {
      return await fs.stat(absPath);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw new VaultError('IO', `Could not stat ${this.rel(absPath)}.`);
    }
  }

  /**
   * On a case-insensitive filesystem, resolves the true on-disk spelling of the deepest existing
   * ancestor of `vaultPath` (which may be the full path itself) by asking `realpath.native` for
   * it, trying shorter prefixes on ENOENT exactly as `assertInsideRoot` already does for
   * containment — so `write`ing `Notes/x.md` when only `notes/` exists is caught here too, not
   * just an outright collision, and the whole walk is driven by that one injectable call (what
   * `tests/storage/local-fs-case.test.ts` fakes to exercise this on a case-sensitive CI runner).
   * When the resolved spelling differs from what was asked only by letter case, returns the
   * corrected vault-relative path: the real spelling for the matched prefix, the caller's own
   * spelling for whatever tail does not exist yet. `null` covers every case this check leaves
   * alone: a case-sensitive filesystem, an exact match, a path that doesn't exist at all yet
   * (nothing to compare), or a difference that isn't case (a symlink, most likely, or any other
   * failure to resolve) — accepted exactly as today.
   */
  private async findCaseMismatch(vaultPath: string): Promise<string | null> {
    if (!this.caseInsensitive || vaultPath === '') return null;
    const segments = vaultPath.split('/');
    let probeLen = segments.length;
    let real: string | null = null;
    let probeAbs = '';
    for (; probeLen > 0; probeLen -= 1) {
      probeAbs = path.join(this.root, ...segments.slice(0, probeLen));
      try {
        // Only a regular file or a folder is worth resolving. realpath on a FIFO OPENS it on
        // macOS and never returns (measured: the suite hung there, three and a half hours, on the
        // very test that guards reads against FIFOs) — that guard runs after this check, so this
        // check must refuse to touch anything else itself. Whatever such a path is, the operation
        // that follows answers for it; a case-only spelling of a FIFO is not worth telling apart.
        // stat (not lstat, not realpath) follows the OS's own case folding without opening
        // anything; a case-sensitive filesystem answers ENOENT here for a wrong spelling, and
        // then this check is not needed at all.
        const probed = await fs.stat(probeAbs).catch((error: unknown) => {
          if (isEnoent(error)) return null; // nothing there: realpath cannot open anything either
          throw error;
        });
        if (probed !== null && !probed.isFile() && !probed.isDirectory()) return null;
        real = await this.realpathNative(probeAbs);
        break;
      } catch (error) {
        if (!isEnoent(error)) return null; // not this check's job — the real operation will say why
      }
    }
    if (real === null) return null; // no ancestor of vaultPath exists at all — nothing to compare
    if (compareCaseSpelling(probeAbs, real) !== 'case-only') return null;
    const tail = segments.slice(probeLen);
    const realRel = this.rel(real);
    return tail.length === 0 ? realRel : `${realRel}/${tail.join('/')}`;
  }

  /** `NOT_FOUND`, worded exactly like a plain missing file — for an operation that only reads or
   *  identifies an existing path (near-miss suggestions then apply the same as for any other
   *  NOT_FOUND). Callers only invoke this once they already know something answers to `vaultPath`
   *  under case-insensitive resolution (a prior stat succeeded), so a mismatch here is always the
   *  whole path, never just an ancestor. */
  private async assertNoCaseNearMiss(vaultPath: string, notFoundMessage: string): Promise<void> {
    if ((await this.findCaseMismatch(vaultPath)) !== null) {
      throw new VaultError('NOT_FOUND', notFoundMessage);
    }
  }

  /** `CONFLICT` for an operation about to create or overwrite `vaultPath` — refuses a write that
   *  would land on an existing file, or inside an existing folder, spelled with different case
   *  than the index already knows it by. */
  private async assertNoCaseConflict(vaultPath: string): Promise<void> {
    const mismatch = await this.findCaseMismatch(vaultPath);
    if (mismatch !== null) {
      throw new VaultError(
        'CONFLICT',
        `${vaultPath} differs only by letter case from the existing "${mismatch}": use that path.`,
      );
    }
  }

  // ---- read ---------------------------------------------------------------

  async read(inputPath: string): Promise<Note> {
    const p = requireFilePath(inputPath);
    const abs = this.abs(p);
    await this.assertInsideRoot(abs);
    const stat = await this.statOrNull(abs);
    if (!stat) throw new VaultError('NOT_FOUND', `${p} does not exist.`);
    await this.assertNoCaseNearMiss(p, `${p} does not exist.`);
    if (stat.isDirectory()) throw new VaultError('INVALID_INPUT', `${p} is a folder, not a file.`);
    // A FIFO, a socket or a device has no end to read up to: readFile would hold a thread of
    // the pool for ever (measured: two such reads starved every other file read in the process).
    if (!stat.isFile()) throw new VaultError('INVALID_INPUT', `${p} is not a regular file.`);
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(abs);
    } catch (error) {
      // Gone between the stat and the read is "not found"; anything else (no permission, a file
      // another program holds locked) is this one note's failure, never the whole batch's.
      if (isEnoent(error)) throw new VaultError('NOT_FOUND', `${p} does not exist.`);
      throw new VaultError('IO', `Could not read ${p}.`);
    }
    return this.toNote(p, bytes, stat);
  }

  /** Shared by `toNote` and `hashOf` so the two never compute a hash over different text. */
  private decodeText(p: string, bytes: Buffer | Uint8Array): string {
    try {
      return strictUtf8.decode(bytes);
    } catch {
      throw new VaultError('ENCODING', `${p} is not valid UTF-8 text.`);
    }
  }

  protected toNote(p: string, bytes: Buffer, stat: Stats): Note {
    return this.noteFrom(p, this.decodeText(p, bytes), stat);
  }

  /** Builds a Note for text this adapter just wrote to `p` — fresh stat, no content re-read.
   *  The content goes through the same decoding as a read of the bytes just written
   *  (`decodeText`: a leading U+FEFF is stripped, a lone surrogate is already U+FFFD on disk), so
   *  the returned content and hash are exactly what a read answers; the bytes on disk are not
   *  touched. */
  private async noteForWritten(p: string, content: string): Promise<Note> {
    const stat = await this.statOrNull(this.abs(p));
    if (!stat) throw new VaultError('IO', `Failed to stat ${p} after writing it.`);
    return this.noteFrom(p, this.decodeText(p, Buffer.from(content, 'utf8')), stat);
  }

  private noteFrom(p: string, content: string, stat: Stats): Note {
    let frontmatter: Record<string, unknown> = {};
    let body = content;
    let hasFrontmatter = false;
    let frontmatterError: string | undefined;
    if (isMarkdownPath(p)) {
      try {
        ({ frontmatter, body, hasFrontmatter } = splitFrontmatter(content));
      } catch (error) {
        // Invalid YAML must never block reading; the note is exposed as body-only, and the
        // reason is kept so writers can refuse to build a new block on top of the broken one.
        if (!(error instanceof VaultError)) throw error;
        frontmatterError = error.message;
      }
    }
    return {
      path: p,
      content,
      frontmatter,
      body,
      hasFrontmatter,
      ...(frontmatterError === undefined ? {} : { frontmatterError }),
      meta: { size: stat.size, modifiedAt: stat.mtime.toISOString() },
      hash: sha256hex(content),
    };
  }

  async batchRead(paths: string[]): Promise<BatchReadResult> {
    assertBatchSize(paths.length);
    const result: BatchReadResult = { notes: [], missing: [], failed: [] };
    // Every read of the batch (at most MAX_BATCH) is started together and all are awaited, so an
    // error that is thrown leaves no read still running; the outcomes are then classified in
    // input order, which is what the one-at-a-time loop produced.
    const settled = await Promise.allSettled(paths.map((raw) => this.read(raw)));
    for (const [i, outcome] of settled.entries()) {
      if (outcome.status === 'fulfilled') {
        result.notes.push(outcome.value);
        continue;
      }
      const error: unknown = outcome.reason;
      const raw = paths[i] as string;
      if (error instanceof VaultError && error.code === 'NOT_FOUND') {
        result.missing.push(normalizeVaultPath(raw));
      } else if (error instanceof VaultError) {
        result.failed.push({ path: normalizedOrRaw(raw), error: error.message });
      } else {
        throw error;
      }
    }
    return result;
  }

  /** True when a file (not a folder) is at the path: a stat, no read. */
  async exists(inputPath: string): Promise<boolean> {
    const p = requireFilePath(inputPath);
    const abs = this.abs(p);
    await this.assertInsideRoot(abs); // the same containment check every other path goes through
    const stat = await this.statOrNull(abs);
    if (stat?.isFile() !== true) return false;
    if ((await this.findCaseMismatch(p)) !== null) return false; // case-only near-miss: not this file
    return true;
  }

  /** The file's modification time from a stat, or null when no file is there: the same checks
   *  as `exists`, no read. */
  async modifiedAt(inputPath: string): Promise<string | null> {
    const p = requireFilePath(inputPath);
    const abs = this.abs(p);
    await this.assertInsideRoot(abs);
    const stat = await this.statOrNull(abs);
    if (stat?.isFile() !== true) return null;
    if ((await this.findCaseMismatch(p)) !== null) return null;
    return stat.mtime.toISOString();
  }

  /**
   * sha256hex of the file's content, or `null` when it does not exist or is a directory —
   * those are the only cases with no comparable "content hash". Text (valid UTF-8, matching
   * `Note.hash`) is hashed as decoded text; content that fails to decode (e.g. a binary
   * attachment written via vault_write_binary) is hashed over its raw bytes instead, so every
   * existing file gets a real, round-trippable hash for expectedHash.
   */
  async hashOf(inputPath: string): Promise<string | null> {
    const p = requireFilePath(inputPath);
    const abs = this.abs(p);
    await this.assertInsideRoot(abs);
    const stat = await this.statOrNull(abs);
    if (!stat?.isFile()) return null; // a folder, or a FIFO/socket/device that would never end
    if ((await this.findCaseMismatch(p)) !== null) return null; // case-only near-miss: not this file
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(abs);
    } catch (error) {
      // As `read` does: gone between the stat and the read is "does not exist" (null here);
      // anything else (no permission, a file another program holds locked) is an IO failure
      // that names the vault path only, never a raw error carrying the absolute one.
      if (isEnoent(error)) return null;
      throw new VaultError('IO', `Could not read ${p}.`);
    }
    return this.hashForBytes(p, bytes);
  }

  /** Same rule `hashOf` documents: decoded text when the bytes are valid UTF-8, raw bytes
   *  otherwise. */
  private hashForBytes(p: string, bytes: Uint8Array): string {
    try {
      return sha256hex(this.decodeText(p, bytes));
    } catch {
      return createHash('sha256').update(bytes).digest('hex');
    }
  }

  // ---- write --------------------------------------------------------------

  protected async atomicWrite(p: string, bytes: Uint8Array): Promise<void> {
    const abs = this.abs(p);
    await this.assertInsideRoot(abs);
    const dir = path.dirname(abs);
    await this.mkdirOrIO(dir);
    const tmp = path.join(dir, `.${path.basename(abs)}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmp, bytes, { flag: 'wx' });
      // Every write goes through this rename — the same transient EPERM/EBUSY/EACCES a folder
      // delete can hit on Windows (a handle another program holds) can just as well land on an
      // ordinary write's tmp-to-real rename; observed on CI as an occasional `IO` on a plain
      // vault_write/canvas update with nothing else wrong.
      await renameWithRetry(tmp, abs);
    } catch {
      await fs.rm(tmp, { force: true });
      throw new VaultError('IO', `Failed to write ${p}.`);
    }
  }

  async write(inputPath: string, content: string, opts: WriteOpts = {}): Promise<Note> {
    const p = requireFilePath(inputPath);
    await this.assertNoCaseConflict(p);
    assertWithinSize(Buffer.byteLength(content, 'utf8'), 'Content');
    if (opts.expectedHash !== undefined) {
      assertExpectedHash(p, await this.hashOf(p), opts.expectedHash);
    }
    let finalContent = content;
    if (opts.mergeFrontmatter && isMarkdownPath(p)) {
      const incoming = splitFrontmatter(content);
      let existingFm: Record<string, unknown> = {};
      try {
        const existing = await this.read(p);
        assertUsableFrontmatter(p, existing);
        existingFm = existing.frontmatter;
      } catch (error) {
        if (!(error instanceof VaultError && error.code === 'NOT_FOUND')) throw error;
      }
      finalContent = joinFrontmatter(
        mergeFrontmatter(existingFm, incoming.frontmatter),
        incoming.body,
      );
      assertWithinSize(Buffer.byteLength(finalContent, 'utf8'), 'Merged content');
    }
    await this.atomicWrite(p, Buffer.from(finalContent, 'utf8'));
    return this.noteForWritten(p, finalContent);
  }

  async writeBinary(
    inputPath: string,
    bytes: Uint8Array,
    mime: string,
    opts: MutateOpts = {},
  ): Promise<string> {
    const p = requireFilePath(inputPath);
    await this.assertNoCaseConflict(p);
    if (!BINARY_MIME_ALLOWLIST.has(mime.toLowerCase())) {
      throw new VaultError(
        'INVALID_INPUT',
        `Media type ${mime} is not allowed. Allowed: ${[...BINARY_MIME_ALLOWLIST.keys()].join(', ')}.`,
      );
    }
    if (!extensionAllowedFor(mime, p)) {
      throw new VaultError(
        'INVALID_INPUT',
        `File extension of ${p} does not match media type ${mime}.`,
      );
    }
    assertWithinSize(bytes.byteLength, 'Binary content', this.maxBinaryBytes);
    if (opts.expectedHash !== undefined) {
      assertExpectedHash(p, await this.hashOf(p), opts.expectedHash);
    }
    await this.atomicWrite(p, bytes);
    return this.hashForBytes(p, bytes);
  }

  async edit(
    inputPath: string,
    patches: TextPatch[],
    dryRun = false,
    opts: MutateOpts = {},
  ): Promise<EditResult> {
    const note = await this.read(inputPath);
    if (opts.expectedHash !== undefined) {
      assertExpectedHash(note.path, note.hash, opts.expectedHash);
    }
    const { content, applied } = applyTextPatches(note.content, patches);
    const diff = unifiedDiff(note.path, note.content, content);
    if (dryRun) return { path: note.path, applied, diff, dryRun, note };
    assertWithinSize(Buffer.byteLength(content, 'utf8'), 'Edited content');
    await this.atomicWrite(note.path, Buffer.from(content, 'utf8'));
    return {
      path: note.path,
      applied,
      diff,
      dryRun,
      note: await this.noteForWritten(note.path, content),
    };
  }

  async append(inputPath: string, content: string, opts: MutateOpts = {}): Promise<Note> {
    const p = requireFilePath(inputPath);
    // Must run before the read below: read() throwing NOT_FOUND for a case-only near-miss would
    // otherwise be swallowed right here as "no existing content" and silently create a second file.
    await this.assertNoCaseConflict(p);
    let existing = '';
    let currentHash: string | null = null;
    try {
      const note = await this.read(p);
      existing = note.content;
      currentHash = note.hash;
    } catch (error) {
      if (!(error instanceof VaultError && error.code === 'NOT_FOUND')) throw error;
    }
    if (opts.expectedHash !== undefined) {
      assertExpectedHash(p, currentHash, opts.expectedHash);
    }
    const separator = existing.length === 0 || existing.endsWith('\n') ? '' : '\n';
    const suffix = content.endsWith('\n') ? '' : '\n';
    const next = `${existing}${separator}${content}${suffix}`;
    assertWithinSize(Buffer.byteLength(next, 'utf8'), 'Appended content');
    await this.atomicWrite(p, Buffer.from(next, 'utf8'));
    return this.noteForWritten(p, next);
  }

  async batchFrontmatterUpdate(updates: FmUpdate[]): Promise<BatchResult> {
    assertBatchSize(updates.length);
    const result: BatchResult = { updated: [], updatedNotes: [], failed: [] };
    for (const update of updates) {
      try {
        const p = requireFilePath(update.path);
        if (!isMarkdownPath(p)) {
          throw new VaultError('INVALID_INPUT', `${p} is not a markdown file.`);
        }
        const note = await this.read(p);
        if (update.expectedHash !== undefined) {
          assertExpectedHash(p, note.hash, update.expectedHash);
        }
        assertUsableFrontmatter(p, note);
        const fm = applyFrontmatterUpdate(note.frontmatter, update.set, update.unset);
        const text = joinFrontmatter(fm, note.body);
        assertWithinSize(Buffer.byteLength(text, 'utf8'), 'Updated content');
        await this.atomicWrite(p, Buffer.from(text, 'utf8'));
        result.updated.push(p);
        result.updatedNotes.push(await this.noteForWritten(p, text));
      } catch (error) {
        if (error instanceof VaultError) {
          result.failed.push({
            path: normalizedOrRaw(update.path),
            error: failedEntryMessage(error),
          });
        } else {
          throw error;
        }
      }
    }
    return result;
  }

  // ---- navigation ----------------------------------------------------------

  async list(prefix = '', opts: ListOpts = {}): Promise<Entry[]> {
    const base = normalizeVaultPath(prefix);
    const depth = opts.depth ?? 1;
    const includeFiles = opts.includeFiles ?? true;
    const includeDirs = opts.includeDirs ?? true;
    const matcher = opts.glob ? picomatch(opts.glob, { dot: false }) : null;

    const baseAbs = this.abs(base);
    await this.assertInsideRoot(baseAbs);
    const baseStat = await this.statOrNull(baseAbs);
    if (!baseStat) throw new VaultError('NOT_FOUND', `${base || '/'} does not exist.`);
    await this.assertNoCaseNearMiss(base, `${base || '/'} does not exist.`);
    if (!baseStat.isDirectory())
      throw new VaultError('INVALID_INPUT', `${base} is a file, not a folder.`);

    const out: Entry[] = [];
    const walk = async (dir: string, level: number): Promise<void> => {
      // A folder or file that disappears between being listed and being read is not an error of
      // the listing: on a vault that other programs write to, it is a Tuesday.
      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(this.abs(dir), { withFileTypes: true });
      } catch (error) {
        if (isEnoent(error)) {
          if (dir !== base) return;
          throw new VaultError('NOT_FOUND', `${base || '/'} does not exist.`);
        }
        // A folder replaced by a file between being listed and being read answers ENOTDIR: gone,
        // like ENOENT, when it is below the base (on the base itself it stays an error below).
        if (isEnotdir(error) && dir !== base) return;
        // A folder below the one asked for that cannot be read contributes nothing (as ripgrep
        // skips it); the folder asked for itself is one clear error. Never the raw Node error:
        // it carries the vault's absolute location.
        if (isUnreadableFolderError(error) && dir !== base) return;
        throw new VaultError('IO', `Could not read folder ${dir || '/'}.`);
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name, 'en'));
      // The files of this folder that will be listed, found by the filters alone; their stats are
      // then taken LIST_STAT_CONCURRENCY at a time. Sub-folders are still walked one after another.
      const wanted: Dirent[] = [];
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.')) continue;
        if (dir === '' && isReservedName(dirent.name)) continue;
        if (dirent.isDirectory() || !dirent.isFile() || !includeFiles) continue;
        const rel = dir === '' ? dirent.name : `${dir}/${dirent.name}`;
        const relToBase = base === '' ? rel : rel.slice(base.length + 1);
        if (matcher === null || matcher(relToBase)) wanted.push(dirent);
      }
      const stats: (Stats | null)[] = [];
      for (let i = 0; i < wanted.length; i += LIST_STAT_CONCURRENCY) {
        const group = wanted.slice(i, i + LIST_STAT_CONCURRENCY);
        const settled = await Promise.allSettled(
          group.map((d) => this.statOrNull(this.abs(dir === '' ? d.name : `${dir}/${d.name}`))),
        );
        // The earliest failure in listing order, once the whole group has settled.
        for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
        for (const outcome of settled) {
          stats.push((outcome as PromiseFulfilledResult<Stats | null>).value);
        }
      }
      let next = 0;
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.')) continue;
        if (dir === '' && isReservedName(dirent.name)) continue;
        const rel = dir === '' ? dirent.name : `${dir}/${dirent.name}`;
        const relToBase = base === '' ? rel : rel.slice(base.length + 1);
        const matches = matcher === null || matcher(relToBase);
        if (dirent.isDirectory()) {
          if (includeDirs && matches) out.push({ path: rel, kind: 'dir' });
          if (level < depth) await walk(rel, level + 1);
        } else if (dirent.isFile() && includeFiles && matches) {
          const stat = stats[next++];
          if (!stat) continue;
          out.push({
            path: rel,
            kind: 'file',
            size: stat.size,
            modifiedAt: stat.mtime.toISOString(),
          });
        }
      }
    };
    await walk(base, 1);
    return out;
  }

  async move(fromInput: string, toInput: string, opts: MutateOpts = {}): Promise<void> {
    const from = requireFilePath(fromInput);
    const to = requireFilePath(toInput);
    const fromAbs = this.abs(from);
    const toAbs = this.abs(to);
    await this.assertInsideRoot(fromAbs);
    await this.assertInsideRoot(toAbs);
    const fromStat = await this.statOrNull(fromAbs);
    if (!fromStat) throw new VaultError('NOT_FOUND', `${from} does not exist.`);
    await this.assertNoCaseNearMiss(from, `${from} does not exist.`);
    await this.assertNoCaseConflict(to);
    if (await this.statOrNull(toAbs))
      throw new VaultError('ALREADY_EXISTS', `${to} already exists.`);
    if (opts.expectedHash !== undefined) {
      if (fromStat.isDirectory()) {
        throw new VaultError(
          'INVALID_INPUT',
          'expectedHash is only supported when moving a single file, not a folder.',
        );
      }
      assertExpectedHash(from, await this.hashOf(from), opts.expectedHash);
    }
    await this.mkdirOrIO(path.dirname(toAbs));
    try {
      await renameWithRetry(fromAbs, toAbs);
    } catch {
      throw new VaultError('IO', `Failed to move ${from} to ${to}.`);
    }
  }

  async softDelete(inputPath: string, confirm: boolean, opts: MutateOpts = {}): Promise<void> {
    if (confirm !== true) {
      throw new VaultError(
        'CONFIRM_REQUIRED',
        'Deletion requires confirm=true. The file is moved to .trash/ (not erased) and can be restored manually.',
      );
    }
    const p = requireFilePath(inputPath);
    const fromAbs = this.abs(p);
    await this.assertInsideRoot(fromAbs);
    const fromStat = await this.statOrNull(fromAbs);
    if (!fromStat) throw new VaultError('NOT_FOUND', `${p} does not exist.`);
    await this.assertNoCaseNearMiss(p, `${p} does not exist.`);
    if (opts.expectedHash !== undefined) {
      if (fromStat.isDirectory()) {
        throw new VaultError(
          'INVALID_INPUT',
          'expectedHash is only supported when deleting a single file, not a folder.',
        );
      }
      assertExpectedHash(p, await this.hashOf(p), opts.expectedHash);
    }

    let target = normalizeVaultPath(`${TRASH_DIR}/${p}`, { allowInternal: true });
    if (await this.statOrNull(this.abs(target))) {
      const name = baseName(p);
      const dot = name.lastIndexOf('.');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const stamped =
        dot > 0 ? `${name.slice(0, dot)}.${stamp}${name.slice(dot)}` : `${name}.${stamp}`;
      const dir = parentDir(p);
      target = normalizeVaultPath(`${TRASH_DIR}/${dir === '' ? stamped : `${dir}/${stamped}`}`, {
        allowInternal: true,
      });
    }
    const toAbs = this.abs(target);
    await this.assertInsideRoot(toAbs, { allowTrash: true });
    await this.mkdirOrIO(path.dirname(toAbs));
    try {
      await renameWithRetry(fromAbs, toAbs);
    } catch (error) {
      // A folder rename can still lose to a handle held open past the whole retry window (on
      // Windows, another program's: a sync client, an antivirus scan): fall back to copying the
      // tree instead of moving it, rather than failing the delete outright. A file has no such
      // fallback — and needs none, a single rename is not expected to be held open this long.
      if (!fromStat.isDirectory() || !isRetryableRenameError(error)) {
        throw new VaultError('IO', `Failed to move ${p} to trash.`);
      }
      try {
        await copyThenRemoveDir(fromAbs, toAbs);
      } catch {
        throw new VaultError('IO', `Failed to move ${p} to trash.`);
      }
    }
  }

  /**
   * Unlinks a file outright — no .trash, no confirm. Internal use only: transaction rollback
   * (Task 7) uses this to undo a file it created mid-transaction. Rejects reserved (`_brainstem/`)
   * and dot paths exactly like every other adapter method.
   */
  async hardDelete(inputPath: string): Promise<void> {
    const p = requireFilePath(inputPath);
    const abs = this.abs(p);
    await this.assertInsideRoot(abs);
    try {
      await fs.unlink(abs);
    } catch (error) {
      if (isEnoent(error)) throw new VaultError('NOT_FOUND', `${p} does not exist.`);
      throw new VaultError('IO', `Failed to delete ${p}.`);
    }
  }

  // ---- search --------------------------------------------------------------

  /**
   * What `search` and `searchCounts` both check and resolve before either engine runs, so the two
   * passes refuse the same inputs with the same codes and look at the same files: the query, the
   * regex length and (without ripgrep) its syntax, the `paths` list filtered by the path policy
   * and by where each one really leads, and the search folder probed. `null` when `paths` was
   * given and nothing in it may be searched.
   */
  private async prepareSearch(query: string, opts: SearchOpts): Promise<PreparedSearch | null> {
    if (typeof query !== 'string' || query.trim() === '') {
      throw new VaultError('INVALID_INPUT', 'Search query must not be empty.');
    }
    const regex = opts.regex === true;
    // The pattern-length cap and the ripgrep-availability check are both about `regex: true`
    // specifically — a literal query is never capped here and works with or without ripgrep.
    // The length check runs first so a malformed pattern is reported as such (INVALID_INPUT)
    // even when ripgrep is also unavailable, rather than being masked by UNSUPPORTED.
    if (regex && query.length > MAX_SEARCH_PATTERN_CHARS) {
      throw new VaultError(
        'INVALID_INPUT',
        `regex pattern exceeds ${MAX_SEARCH_PATTERN_CHARS} characters (got ${query.length}).`,
      );
    }
    // Ripgrep validates its own (much larger) regex syntax itself, on the spawned process; the JS
    // fallback's reduced syntax is validated up front, here, by compiling before any file is
    // read — so a malformed pattern fails the same way (INVALID_INPUT, before any I/O) whether or
    // not ripgrep happens to be installed.
    let safeSearchMatcher: SafeSearchMatcher | null = null;
    if (regex && !this.rg) {
      try {
        safeSearchMatcher = compileSafeSearch(query, { caseSensitive: opts.caseSensitive });
      } catch (error) {
        if (error instanceof VaultError && error.code === 'INVALID_INPUT') {
          throw new VaultError(
            'INVALID_INPUT',
            `${error.message} This server found no usable ripgrep at startup (brainstem_ping → ` +
              'search says why), so only this reduced regex syntax is available (literals, ., ' +
              'character classes, * + ? {m,n}, alternation, grouping); with ripgrep the full ' +
              'syntax is available.',
          );
        }
        throw error;
      }
    }
    if (opts.paths !== undefined && opts.paths.length > MAX_SEARCH_PATHS) {
      throw new VaultError(
        'INVALID_INPUT',
        `paths must have at most ${MAX_SEARCH_PATHS} entries (got ${opts.paths.length}).`,
      );
    }
    // ripgrep does NOT apply --glob filters to files named explicitly on the command line (only
    // to files it discovers itself while walking a directory), and the JS fallback's extension
    // check alone would let a reserved/dot path with an allowed extension through (e.g.
    // `_brainstem/state.json`, which is valid `.json`). So an explicit `paths` list is filtered
    // here, once, before either backend ever sees it — using exactly the predicate list()'s own
    // directory walk uses — rather than relying on ripgrep's globs or the extension check alone.
    // The spelling filter is not enough: a link inside the vault can lead into the reserved or a
    // hidden folder, and ripgrep opens a file argument even when it is a link. So each remaining
    // path is also checked for where it really leads; one the check refuses is dropped.
    const spelled = opts.paths?.filter((p) => !isPolicyForbidden(p));
    const paths =
      spelled === undefined
        ? undefined
        : (
            await Promise.all(
              spelled.map(async (p) => {
                try {
                  await this.assertInsideRoot(this.abs(p));
                  return p;
                } catch (e) {
                  if (e instanceof VaultError) return null;
                  throw e;
                }
              }),
            )
          ).filter((p): p is string => p !== null);
    if (paths?.length === 0) return null;

    const prefix = normalizeVaultPath(opts.pathPrefix ?? '');
    const caseSensitive = opts.caseSensitive ?? false;

    const prefixAbs = this.abs(prefix);
    await this.assertInsideRoot(prefixAbs);
    const st = await this.statOrNull(prefixAbs);
    if (!st) throw new VaultError('NOT_FOUND', `${prefix || '/'} does not exist.`);
    await this.assertNoCaseNearMiss(prefix, `${prefix || '/'} does not exist.`);
    if (!st.isDirectory())
      throw new VaultError('INVALID_INPUT', `${prefix} is a file, not a folder.`);

    // One probe for both engines: a search root that cannot be opened is one clear error, not an
    // empty result (ripgrep) or a raw Node error with the vault's location in it (builtin). Not
    // when the files to search are named: nothing is listed then, and a folder that can be
    // entered but not listed must not fail a search of files that can be read.
    if (paths === undefined) {
      try {
        await (await fs.opendir(prefixAbs)).close();
      } catch (error) {
        if (!isEnoent(error)) throw new VaultError('IO', `Could not read folder ${prefix || '/'}.`);
        throw new VaultError('NOT_FOUND', `${prefix || '/'} does not exist.`);
      }
    }
    return { regex, prefix, caseSensitive, paths, matcher: safeSearchMatcher };
  }

  async search(query: string, opts: SearchOpts = {}): Promise<Match[]> {
    const prepared = await this.prepareSearch(query, opts);
    if (prepared === null) return [];
    const { regex, prefix, caseSensitive, paths, matcher } = prepared;
    // The ceiling is MAX_SEARCH_SCAN, not MAX_SEARCH_RESULTS: the tool layer's public `limit`
    // input is already capped at MAX_SEARCH_RESULTS by its own Zod schema, but vault_search's
    // full-vault-scan fallback (when a tags/where candidate list is itself too large to trust)
    // legitimately asks the adapter for up to MAX_SEARCH_SCAN raw matches to filter afterwards —
    // this must not be silently re-clamped back down to 50 here.
    const limit = Math.max(1, Math.min(opts.limit ?? MAX_SEARCH_RESULTS, MAX_SEARCH_SCAN));
    const perFile =
      opts.maxPerFile === undefined ? undefined : Math.max(1, Math.min(opts.maxPerFile, limit));

    const matches = this.rg
      ? await this.searchRipgrep(query, prefix, limit, caseSensitive, regex, paths, perFile)
      : await this.searchJs(query, prefix, limit, caseSensitive, paths, matcher, perFile);
    return matches.sort((a, b) => (a.path === b.path ? a.line - b.line : a.path < b.path ? -1 : 1));
  }

  /**
   * The first pass of a ranked vault_search: for every file with at least one matching line, how
   * many matching lines it has. Same preparation as `search` (`prepareSearch`), same engine, same
   * exclusions; no limit.
   */
  async searchCounts(query: string, opts: SearchOpts = {}): Promise<Map<string, number>> {
    const prepared = await this.prepareSearch(query, opts);
    if (prepared === null) return new Map();
    const { regex, prefix, caseSensitive, paths, matcher } = prepared;
    return this.rg
      ? await this.countRipgrep(query, prefix, caseSensitive, regex, paths)
      : await this.countJs(query, prefix, caseSensitive, paths, matcher);
  }

  /** The files the builtin engine reads, in the order it reads them. */
  private async jsCandidates(prefix: string, paths?: string[]): Promise<string[]> {
    return paths
      ? paths
      : (await this.list(prefix, { depth: Number.POSITIVE_INFINITY, includeDirs: false })).map(
          (e) => e.path,
        );
  }

  /** A candidate's lines for the builtin engine, or null when it is skipped: not a text file,
   *  unreadable, not UTF-8, or ruled out whole by the regex prefilter. */
  private async jsLines(
    candidate: string,
    regexMatcher: SafeSearchMatcher | null | undefined,
  ): Promise<string[] | null> {
    if (!LocalFSAdapter.TEXT_EXTENSIONS.has(path.extname(candidate).toLowerCase())) return null;
    let text: string;
    try {
      text = strictUtf8.decode(await fs.readFile(this.abs(candidate)));
    } catch {
      return null;
    }
    // The required-literal prefilter (src/vault/safe-regex.ts) rules out a whole file with one
    // pass over its raw text, before ever splitting it into lines: the line test already runs
    // the same check per LINE, but a file that fails it can never have a matching line, so this
    // skips the split (and every per-line NFA run that would otherwise have to reject one at a
    // time) entirely for a file the required literal doesn't appear in anywhere.
    if (regexMatcher?.cannotMatch(text)) return null;
    return text.split('\n');
  }

  /** The builtin engine's per-line test: the compiled regex, or a (case-folded) substring. */
  private static jsLineTest(
    query: string,
    caseSensitive: boolean,
    regexMatcher: SafeSearchMatcher | null | undefined,
  ): (line: string) => boolean {
    if (regexMatcher) return (line) => regexMatcher.find(line) !== null;
    const needle = caseSensitive ? query : query.toLowerCase();
    return (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }

  private async searchJs(
    query: string,
    prefix: string,
    limit: number,
    caseSensitive: boolean,
    paths?: string[],
    /** Compiled once by `search()` and reused across every candidate file/line — never recompiled
     *  per line — when `regex: true` was requested and ripgrep is not available (see
     *  `src/vault/safe-regex.ts`). `null` for a literal (non-regex) search. */
    regexMatcher?: SafeSearchMatcher | null,
    perFile = Number.POSITIVE_INFINITY,
  ): Promise<Match[]> {
    const candidates = await this.jsCandidates(prefix, paths);
    const hit = LocalFSAdapter.jsLineTest(query, caseSensitive, regexMatcher);
    const out: Match[] = [];
    for (const candidate of candidates) {
      const lines = await this.jsLines(candidate, regexMatcher);
      if (lines === null) continue;
      let inFile = 0;
      for (let i = 0; i < lines.length && out.length < limit && inFile < perFile; i += 1) {
        const line = lines[i] ?? '';
        // the line as it is, trailing whitespace included: ripgrep mode returns the same bytes, and
        // an agent may hand this text back to vault_edit as the exact string to replace
        if (hit(line)) {
          out.push({ path: candidate, line: i + 1, text: clampMatchText(line) });
          inFile += 1;
        }
      }
      if (out.length >= limit) break;
    }
    return out;
  }

  private async countJs(
    query: string,
    prefix: string,
    caseSensitive: boolean,
    paths: string[] | undefined,
    regexMatcher: SafeSearchMatcher | null,
  ): Promise<Map<string, number>> {
    const candidates = await this.jsCandidates(prefix, paths);
    const hit = LocalFSAdapter.jsLineTest(query, caseSensitive, regexMatcher);
    // Every candidate is read once, as the one-at-a-time loop would (a count has no limit to stop
    // at), by at most SEARCH_COUNT_READ_CONCURRENCY workers taking the next one in turn; each
    // count lands at its candidate's own place, so the map is filled in candidate order after.
    const perCandidate = new Array<number>(candidates.length).fill(0);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < candidates.length) {
        const i = next;
        next += 1;
        const lines = await this.jsLines(candidates[i] as string, regexMatcher);
        if (lines === null) continue;
        let count = 0;
        for (const line of lines) if (hit(line)) count += 1;
        perCandidate[i] = count;
      }
    };
    const workers = Math.min(SEARCH_COUNT_READ_CONCURRENCY, candidates.length);
    // All settled before anything is thrown, so no read is left running behind an error.
    const settled = await Promise.allSettled(Array.from({ length: workers }, worker));
    for (const outcome of settled) if (outcome.status === 'rejected') throw outcome.reason;
    const counts = new Map<string, number>();
    for (const [i, candidate] of candidates.entries()) {
      const count = perCandidate[i] as number;
      if (count > 0) counts.set(candidate, count);
    }
    return counts;
  }

  /**
   * The arguments that say WHAT ripgrep searches, shared by the line search and the count pass so
   * the two can never disagree on a pattern, a filter or an exclusion: the pattern mode, the line
   * ends, the extension includes, the dot and reserved excludes, the pattern and the targets.
   */
  private rgPatternArgs(
    query: string,
    prefix: string,
    regex: boolean,
    paths: string[] | undefined,
    crlf: boolean,
  ): string[] {
    return [
      // Regex mode drops -F/--fixed-strings so ripgrep's (RE2-derived, linear-time) regex engine
      // applies; --pcre2 is never enabled (Global Constraint — no backtracking engine on
      // user-supplied patterns). Literal mode is byte-for-byte the existing behaviour.
      ...(regex ? [] : ['--fixed-strings']),
      // Regex mode only: treat \r\n as the line end, so `$` (and `^`) work on a note with Windows
      // line ends instead of silently never matching. Not for a literal search: nothing to anchor.
      ...(crlf ? ['--crlf'] : []),
      // Per-extension include globs only make sense while ripgrep is walking a directory itself.
      // An explicit `paths` list is already the exact candidate set (drawn from the index), so
      // the includes are dropped for it.
      ...(paths === undefined
        ? [...LocalFSAdapter.TEXT_EXTENSIONS].flatMap((ext) => ['--glob', `*${ext}`])
        : []),
      // ripgrep applies "last matching glob wins", so these excludes must come after any
      // extension includes above — otherwise an unanchored include like `*.md` would re-include
      // everything under an excluded directory that happens to have an allowed extension.
      // NOTE: these globs only take effect when ripgrep is walking `prefix` itself
      // (paths === undefined): ripgrep does NOT apply --glob filters to files named explicitly on
      // the command line. When `paths` is given, nothing that is dot-hidden, reserved or leads
      // there is searched because of the filter and the resolved-location check in
      // prepareSearch() above, not because of the globs below (the dot-file and dot-folder globs
      // and the reserved `--iglob`); they stay for the directory-walk case.
      '--glob',
      '!.*',
      '--glob',
      '!**/.*/**',
      // A leading '/' anchors this glob to `cwd` (set below to the vault root) rather than to
      // wherever the server process happens to be running, and rather than matching the
      // `_brainstem` basename at any depth, so a legitimate nested look-alike such as
      // `notes/_brainstem/x.md` is still searchable. `--iglob` (not `--glob`) so a folder named
      // `_Brainstem` on a disk that folds letter case is excluded too; the glob folds ASCII
      // only, so the result handlers also drop anything isPolicyForbidden (the backstop).
      '--iglob',
      `!/${RESERVED_DIR}/**`,
      ...(regex ? ['-e', query] : []),
      '--',
      // Literal mode keeps the query as the bare positional pattern (unchanged from before);
      // regex mode already carried it via -e above, so only the search target(s) follow --.
      // `paths` are resolved to absolute paths (like the single-prefix case below) so ripgrep's
      // output always reports absolute paths, which this.rel() can convert back correctly
      // regardless of how ripgrep echoes a given path argument.
      ...(regex ? [] : [query]),
      ...(paths ? paths.map((p) => this.abs(p)) : [this.abs(prefix)]),
    ];
  }

  /** A pattern ripgrep refused, as the same INVALID_INPUT the builtin engine raises, so a caller
   *  can correct it; null when the failure was something else. */
  private static rgPatternError(stderrText: string, regex: boolean): VaultError | null {
    if (!regex) return null;
    if (/^rg: regex parse error:/m.test(stderrText)) {
      const reason = /^error: (.+)$/m.exec(stderrText)?.[1]?.trim();
      return new VaultError(
        'INVALID_INPUT',
        `Invalid regular expression${reason ? `: ${reason}` : ''}.`,
      );
    }
    const literal = /^rg: the literal "([^"\n]+)" is not allowed in a regex$/m.exec(
      stderrText,
    )?.[1];
    if (literal !== undefined) {
      return new VaultError(
        'INVALID_INPUT',
        `Invalid regular expression: the literal "${literal}" is not allowed in a regex.`,
      );
    }
    return null;
  }

  /** `--crlf` made ripgrep refuse a pattern that names a carriage return (`end\r?$`, `[\r]`). */
  private static rgRefusedCrlf(
    exitCode: number | null,
    crlf: boolean,
    stderrText: string,
  ): boolean {
    return (
      exitCode === 2 && crlf && stderrText.includes('the literal "\\r" is not allowed in a regex')
    );
  }

  private async searchRipgrep(
    query: string,
    prefix: string,
    limit: number,
    caseSensitive: boolean,
    regex: boolean,
    paths?: string[],
    perFile?: number,
    // Only the one retry below turns this off: ripgrep refuses a pattern that names `\r` under it.
    crlf = regex,
  ): Promise<Match[]> {
    if (!this.rg) return [];
    const args = [
      // First, always: a user's ripgrep config file (RIPGREP_CONFIG_PATH) must not widen the
      // search past the vault (--follow) or switch on the backtracking engine (--pcre2).
      '--no-config',
      '--json',
      '--no-messages',
      '--no-ignore',
      caseSensitive ? '--case-sensitive' : '--ignore-case',
      '--max-count',
      String(perFile ?? limit),
      ...this.rgPatternArgs(query, prefix, regex, paths, crlf),
    ];
    const rg = this.rg;
    const out: Match[] = [];
    return await new Promise<Match[]>((resolve, reject) => {
      const child = spawn(rg, args, {
        cwd: this.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let killedForLimit = false;
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };
      // Drained; only ripgrep's own pattern-parse explanation is ever read from it (bounded), never
      // surfaced as is: other stderr text may contain vault paths.
      let stderrText = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrText.length < 4096) stderrText += chunk;
      });
      let sawSummary = false;
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        if (killedForLimit || line === '') return;
        let event: {
          type: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event.type === 'summary') sawSummary = true;
        if (event.type !== 'match' || !event.data?.path?.text) return;
        const text = (event.data.lines?.text ?? '').replace(/\r?\n$/, '');
        const matchPath = this.rel(event.data.path.text);
        if (isPolicyForbidden(matchPath)) return;
        out.push({
          path: matchPath,
          line: event.data.line_number ?? 0,
          text: clampMatchText(text),
        });
        if (out.length >= limit) {
          killedForLimit = true;
          rl.close();
          child.kill();
        }
      });
      child.on('error', () => {
        finish(() => reject(new VaultError('IO', 'Search failed.')));
      });
      child.on('close', (exitCode) => {
        finish(() => {
          // exit 1 == ripgrep found no matches. Exit 2 WITH a summary record means it ran to the
          // end but could not read some file (an offline cloud placeholder, a locked file): the
          // builtin engine skips such a file, so the matches found stand.
          if (
            killedForLimit ||
            exitCode === 0 ||
            exitCode === 1 ||
            (exitCode === 2 && sawSummary)
          ) {
            resolve(out);
          } else if (LocalFSAdapter.rgRefusedCrlf(exitCode, crlf, stderrText)) {
            // Searched once more without `--crlf`, such a pattern behaves as it did before
            // `--crlf` was added; same arguments otherwise, so the same limit and exclusions.
            resolve(
              this.searchRipgrep(query, prefix, limit, caseSensitive, regex, paths, perFile, false),
            );
          } else {
            const patternError =
              exitCode === 2 ? LocalFSAdapter.rgPatternError(stderrText, regex) : null;
            reject(patternError ?? new VaultError('IO', 'Search failed.'));
          }
        });
      });
    });
  }

  /**
   * ripgrep's count pass (`--count --with-filename --null`: `path NUL count LF` for each file
   * with at least one matching line — lines, not occurrences). The same pattern, filter and
   * exclusion arguments as the line search (`rgPatternArgs`), the same `--no-config` first, the
   * same policy backstop on every path it reports, the same `--crlf` retry.
   */
  private async countRipgrep(
    query: string,
    prefix: string,
    caseSensitive: boolean,
    regex: boolean,
    paths?: string[],
    crlf = regex,
  ): Promise<Map<string, number>> {
    if (!this.rg) return new Map();
    const args = [
      // First, always (see searchRipgrep).
      '--no-config',
      '--count',
      '--with-filename',
      '--null',
      '--no-messages',
      '--no-ignore',
      caseSensitive ? '--case-sensitive' : '--ignore-case',
      ...this.rgPatternArgs(query, prefix, regex, paths, crlf),
    ];
    const rg = this.rg;
    const counts = new Map<string, number>();
    const record = (rawPath: Buffer, rawCount: Buffer): void => {
      let absPath: string;
      try {
        absPath = strictUtf8.decode(rawPath);
      } catch {
        return; // a path that is not UTF-8: the line search skips it too (no `path.text`)
      }
      const filePath = this.rel(absPath);
      if (isPolicyForbidden(filePath)) return;
      const count = Number(rawCount.toString('ascii'));
      if (Number.isInteger(count) && count > 0) counts.set(filePath, count);
    };
    return await new Promise<Map<string, number>>((resolve, reject) => {
      const child = spawn(rg, args, {
        cwd: this.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let settled = false;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        fn();
      };
      let stderrText = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrText.length < 4096) stderrText += chunk;
      });
      // A path may hold a line feed but never a NUL: each record is read up to its NUL, then
      // its count up to the next line feed.
      let pending: Buffer = Buffer.alloc(0);
      child.stdout?.on('data', (chunk: Buffer) => {
        pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
        let start = 0;
        for (;;) {
          const nul = pending.indexOf(0, start);
          if (nul === -1) break;
          const lf = pending.indexOf(0x0a, nul);
          if (lf === -1) break;
          record(pending.subarray(start, nul), pending.subarray(nul + 1, lf));
          start = lf + 1;
        }
        pending = pending.subarray(start);
      });
      child.on('error', () => {
        finish(() => reject(new VaultError('IO', 'Search failed.')));
      });
      child.on('close', (exitCode) => {
        finish(() => {
          // exit 1 == no matches. Exit 2 with nothing on stderr: `--no-messages` silenced a file
          // it could not read, which the builtin engine skips too; the counts found stand.
          // ASSUMPTION: `--count` writes no summary record, so unlike the line search (which
          // trusts exit 2 only after its JSON summary) this cannot tell that case from a fatal
          // failure that prints nothing; such a failure would give partial counts, not IO.
          // Checked against ripgrep 16: a bad pattern and a bad argument still print under
          // `--no-messages`; a target that is gone prints nothing, and there the line search too
          // ends with a summary and no matches (the folder was probed in prepareSearch, so only
          // a folder removed in between gets here).
          if (exitCode === 0 || exitCode === 1 || (exitCode === 2 && stderrText.trim() === '')) {
            resolve(counts);
          } else if (LocalFSAdapter.rgRefusedCrlf(exitCode, crlf, stderrText)) {
            resolve(this.countRipgrep(query, prefix, caseSensitive, regex, paths, false));
          } else {
            const patternError =
              exitCode === 2 ? LocalFSAdapter.rgPatternError(stderrText, regex) : null;
            reject(patternError ?? new VaultError('IO', 'Search failed.'));
          }
        });
      });
    });
  }

  // ---- watch ---------------------------------------------------------------

  watch(onChange: (event: ChangeEvent) => void, onError?: (error: unknown) => void): Unsubscribe {
    const watcher = new FolderWatcher({
      root: this.root,
      pollMs: this.watchPollMs,
      ...(this.watchRetryMs !== undefined ? { retryMs: this.watchRetryMs } : {}),
      onChange,
      ...(onError ? { onError } : {}),
    });
    this.watcher = watcher;
    return () => {
      watcher.close();
      if (this.watcher === watcher) this.watcher = null;
    };
  }

  /** Resolves when the most recent `watch()`'s first scan is done; at once when there is none. */
  async watchReady(): Promise<void> {
    try {
      await this.watcher?.ready;
    } catch {
      /* a failed first scan is the watcher's own error event's business, not a reason to wait */
    }
  }

  /**
   * Stats of the watcher the most recent `watch()` started, and of that one only. Once it is
   * stopped this returns `null`, even if an earlier watcher is still running.
   */
  watchStats(): WatchStats | null {
    return this.watcher ? this.watcher.stats() : null;
  }
}
