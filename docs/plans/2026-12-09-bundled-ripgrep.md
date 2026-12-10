# Bundled ripgrep Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Claude Desktop bundle (`.mcpb`) carries ripgrep 16.0.0 for Windows x64, macOS arm64, macOS x64 and Linux x64, so `vault_search` runs on ripgrep for everyone who installs the bundle with nothing else to install; where the bundled binary cannot run, the server behaves exactly as it does today.

**Architecture:** A build-time script downloads the pinned official release archives, checks their SHA-256 against values committed in this repository and unpacks one binary per platform into `vendor/ripgrep/<platform>-<arch>/`; `npm run bundle` copies that folder into the bundle. At startup the stdio server probes, in order, the bundled binary next to its own entry file, `rg` on `PATH`, then falls back to the builtin engine. ripgrep is always spawned by absolute path.

**Tech Stack:** Node 24 (native TypeScript), `fflate` (devDependency: zip and gzip), Vitest 4, GitHub Actions, `@anthropic-ai/mcpb` 2.1.2.

**Spec:** there is no separate spec. The *Design* section below is the specification; it supersedes the "ripgrep is not bundled" decision in `docs/plans/2026-09-21-claude-desktop-integration.md` (phase 5) and extends ADR 0008.

## Why

Most colleagues reach the vault through the Claude Desktop bundle, and none of them has ripgrep. On macOS installing it would not help anyway: an app started from the Dock does not inherit the shell's `PATH`, so a Homebrew `rg` is not found. Measured on 2026-12-09 on the owner's 37,707-note vault (read-only stdio server, same queries, p50 of 4–5 runs):

| `vault_search` | builtin engine | ripgrep 16.0.0 |
|---|---|---|
| literal, with hits | 919–984 ms | 11–13 ms |
| literal, no match (whole vault read) | 4,703 ms | 60 ms |
| regex, with hits | 983 ms | 13 ms |
| regex, no match | 4,465 ms | 59 ms |
| literal + `where` narrowing | 1,385 ms | 40 ms |
| literal + `pathPrefix` | 113 ms | 14 ms |

Cost: the packed bundle grows from 0.43 MB to about 8 MB (four binaries of 3.8–5.2 MB each, 17.4 MB unpacked).

September's reason for deferring ("Gatekeeper on macOS would refuse an unsigned binary") was an assumption nobody tested. Task 8 tests it on a real Mac, and the fallback makes the outcome safe either way.

## Design

1. **Source of the binaries.** The official release assets of `BurntSushi/ripgrep` 16.0.0 (dual-licensed MIT or Unlicense), unmodified. Their archive hashes are pinned in `scripts/ripgrep-vendor.ts` and checked before anything is unpacked. The hashes are not fetched at build time: a hash read from the same place as the archive protects against nothing.
2. **Layout.** `vendor/ripgrep/<platform>-<arch>/rg` (`rg.exe` on Windows), named after `process.platform` and `process.arch`. The same relative path holds in a checkout (`<repo>/vendor/ripgrep/`, gitignored) and in the bundle (`<bundle>/vendor/ripgrep/`), so one expression finds both: `path.join(import.meta.dirname, '..', 'vendor', 'ripgrep')`, evaluated in the entry file (`src/stdio-main.ts`, bundled to `dist/stdio-main.js`).
3. **Probe order at startup, once:** bundled binary for this platform → `rg` on `PATH` → builtin engine. A candidate counts only if `<file> --version` prints `ripgrep <x.y.z>` within 10 s. The probe never throws and never blocks startup longer than that.
4. **Absolute paths only.** ripgrep is never spawned by a bare command name. On Windows libuv looks a bare name up in the child's working directory before `PATH`, and `searchRipgrep` runs with the vault as working directory, so a file called `rg.exe` in the vault root could be run instead (read from libuv's source, not reproduced here). Resolving `PATH` ourselves and skipping relative entries removes the question.
5. **No console window on Windows:** every spawn of ripgrep passes `windowsHide: true`.
6. **Observable:** `brainstem_ping`'s `search` block gains `ripgrep: { source: 'bundled' | 'path', version }` when ripgrep is in use, and `bundledRipgrepError: <short code>` when a bundled binary exists for this platform but could not be run. The code never contains a path.
7. **Platforms not covered** (Linux arm64, anything else): no bundled binary, so `PATH` or the builtin engine, as today. Windows on ARM tries `win32-arm64` (not shipped) and then `win32-x64`, which Windows 11 runs under emulation.
8. **Docker image:** unchanged, it keeps Debian's ripgrep from `PATH`.

## Global Constraints

- TypeScript runs natively on Node 24: `erasableSyntaxOnly` (no enums, no parameter properties, no namespaces), relative imports carry `.ts`, `import type` for types.
- Biome: 2 spaces, single quotes, semicolons, trailing commas, 100 columns. `npm run lint:fix` before every commit.
- TDD: the failing test first. External processes, the network and the clock are injected through options or a `deps` object, never mocked globally. `npm test` must pass with no network.
- Tests run on Linux, macOS and Windows. Never hand-write a POSIX absolute path; build paths with `path.join`, or `node:path/win32` / `node:path/posix` when the code under test takes an injected platform. File mode assertions are skipped on Windows (`if (process.platform !== 'win32')`), never the whole test.
- No private data in fixtures, docs or commit messages: invented note names and text only.
- `_brainstem/` stays invisible to search on every engine and every OS. A failing reserved-folder test is a stop-and-report, not something to skip.
- Never print, log or commit secrets. Probe error codes and log lines carry no file paths from the vault.
- Conventional Commits. End each commit message with the attribution line your own session specifies.
- This change adds output fields to `brainstem_ping`, so it is a release: v0.9.0 (Task 7).
- Before reporting a task done: `npm run lint:fix && npm run typecheck && npm test`.

## Review Focus

Failure modes a person installing the bundle is most likely to meet. Each is pinned by a test in the task named.

1. **The bundled binary exists but cannot run** (blocked by the operating system, wrong architecture, damaged file): the server starts normally, uses `PATH` or the builtin engine, and `brainstem_ping` shows `bundledRipgrepError`. Task 2.
2. **The executable bit is lost when the bundle is unpacked** (macOS, Linux): restored at startup, ripgrep is used. Task 2.
3. **The probe never returns** (antivirus scanning a new file, an operating-system dialog waiting for the user): given up after 10 s, fallback, startup continues. Task 2.
4. **Install folder or vault folder with spaces and non-ASCII letters** (Windows user names): hits come back with correct vault-relative paths. Task 3.
5. **A file named `rg.exe` (or `rg`) in the vault root:** never executed. Task 3.

## File Structure

| File | Responsibility |
|---|---|
| `scripts/ripgrep-vendor.ts` (new) | The pinned table; download, verify, unpack into `vendor/ripgrep/` |
| `src/storage/ripgrep-locate.ts` (new) | Find a runnable ripgrep: bundled, then `PATH`; report source, version, failure code |
| `src/storage/local-fs.ts` | Use the locator; absolute path and `windowsHide` on spawn |
| `src/stdio-main.ts`, `src/main.ts` | Probe once at boot, pass the path to the runtime and the probe to the server factory, log |
| `src/mcp/factory.ts` | `brainstem_ping` `search` fields |
| `scripts/bundle-pack.ts`, `scripts/bundle-manifest.ts` | Vendor, copy into the bundle, verify the packed file, texts |
| `tests/helpers/ripgrep.ts` (new) | The one place tests learn whether a real ripgrep is available |
| `.github/workflows/ci.yml` | Run the ripgrep suites on three systems; test the packed bundle on three systems |

## Order of work

Branch `feat/bundled-ripgrep` from `main`. Tasks 1 to 7 in order: each uses the interfaces of the ones before it. Task 6 needs a pushed branch and a draft pull request, because its proof is the CI run. Task 8 is the owner's and gates the merge.

---

### Task 1: Vendor script

**Files:**
- Create: `scripts/ripgrep-vendor.ts`
- Create: `tests/scripts/ripgrep-vendor.test.ts`
- Modify: `package.json` (script `"vendor:ripgrep": "node scripts/ripgrep-vendor.ts"`; devDependency `fflate` `^0.8.3`, already installed transitively through `@anthropic-ai/mcpb`)
- Modify: `.gitignore` (add `/vendor/`)

**Interfaces:**
- Produces:

```ts
export const RIPGREP_VERSION = '16.0.0';
export interface RipgrepAsset {
  target: string; // `${process.platform}-${process.arch}`
  archive: string;
  sha256: string; // of the archive
  binary: 'rg' | 'rg.exe';
}
export const RIPGREP_ASSETS: readonly RipgrepAsset[] = [
  { target: 'win32-x64', archive: 'ripgrep-16.0.0-x86_64-pc-windows-msvc.zip', sha256: 'f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931', binary: 'rg.exe' },
  { target: 'darwin-arm64', archive: 'ripgrep-16.0.0-aarch64-apple-darwin.tar.gz', sha256: '5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1', binary: 'rg' },
  { target: 'darwin-x64', archive: 'ripgrep-16.0.0-x86_64-apple-darwin.tar.gz', sha256: 'aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa', binary: 'rg' },
  { target: 'linux-x64', archive: 'ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz', sha256: '54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0', binary: 'rg' },
];
export const RIPGREP_LICENSE_FILES = ['COPYING', 'LICENSE-MIT', 'UNLICENSE'] as const;
export function hostTarget(platform?: NodeJS.Platform, arch?: string): string;
export interface VendorRipgrepOptions {
  vendorDir: string;
  targets?: readonly string[]; // default: every asset
  assets?: readonly RipgrepAsset[]; // default: RIPGREP_ASSETS (tests pass fixtures)
  fetchArchive?: (url: string) => Promise<Uint8Array>; // default: global fetch
}
export interface VendoredBinary { target: string; file: string; fetched: boolean }
export async function vendorRipgrep(opts: VendorRipgrepOptions): Promise<VendoredBinary[]>;
```

The four hashes were computed on 2026-12-09 from the downloaded assets and match the `.sha256` file published next to each one.

Behaviour the tests do not fully determine:

- URL: `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${archive}`. Default fetch: three attempts, 2 s apart, a non-200 answer is an error.
- The hash is checked before any parsing. A mismatch throws an `Error` naming the archive, the expected and the actual hash, and writes nothing for that target.
- Inside each archive everything sits under one top folder named like the archive without its extension (`ripgrep-16.0.0-x86_64-unknown-linux-musl/rg`, `…-pc-windows-msvc/rg.exe`, plus `COPYING`, `LICENSE-MIT`, `UNLICENSE`).
- `.zip`: `unzipSync` from `fflate` with a `filter`. `.tar.gz`: `gunzipSync`, then a small ustar walker (512-byte headers: name at 0/100 bytes, size as octal at 124/12, type flag at 156, prefix at 345/155; regular files are type `'0'` or NUL; every other type is skipped).
- Written: `<vendorDir>/<target>/<binary>` (tmp file + rename in the same folder, mode `0o755`), `<vendorDir>/<target>/.archive-sha256` (the hash and a newline), the three licence files and `NOTICE.md` in `<vendorDir>/`.
- A target whose `.archive-sha256` equals the pinned hash and whose binary exists is skipped with `fetched: false` and no network call.
- A requested target that is not in the table is left out of the result, without an error.
- CLI: no argument vendors every asset; `--host` vendors only `hostTarget()`, and on a host without a pinned binary prints `no pinned ripgrep for <target>: the server will use PATH or the builtin engine` and exits 0. One line per target on stdout.
- `NOTICE.md`, exact text (version from the constant):

```markdown
# Third-party software in this folder

ripgrep 16.0.0 — https://github.com/BurntSushi/ripgrep — © Andrew Gallant, dual-licensed MIT or
Unlicense (see COPYING, LICENSE-MIT and UNLICENSE here). The binaries are the unmodified official
release assets; the SHA-256 of each archive is pinned in scripts/ripgrep-vendor.ts of
https://github.com/vaneavasco/brainstem-mcp.

The release binaries link PCRE2 statically (BSD-3-Clause WITH PCRE2-exception, see the LICENCE file
of https://github.com/PCRE2Project/pcre2). brainstem-mcp never enables it: `--pcre2` is never passed.
```

- [ ] **Step 1: Write the failing tests** in `tests/scripts/ripgrep-vendor.test.ts`. Fixture archives are built in the test: `zipSync`/`gzipSync` from `fflate`, and a local helper that writes ustar headers. Fixture assets carry the fixture's own hash.

```ts
it('pins ripgrep 16.0.0 for four targets', () => {
  expect(RIPGREP_VERSION).toBe('16.0.0');
  expect(RIPGREP_ASSETS.map((a) => `${a.target} ${a.archive} ${a.sha256} ${a.binary}`)).toEqual([
    'win32-x64 ripgrep-16.0.0-x86_64-pc-windows-msvc.zip f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931 rg.exe',
    'darwin-arm64 ripgrep-16.0.0-aarch64-apple-darwin.tar.gz 5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1 rg',
    'darwin-x64 ripgrep-16.0.0-x86_64-apple-darwin.tar.gz aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa rg',
    'linux-x64 ripgrep-16.0.0-x86_64-unknown-linux-musl.tar.gz 54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0 rg',
  ]);
});
it('refuses an archive whose hash differs and writes nothing for it');
// rejects.toThrow(/sha256/i); message contains the archive name; <vendorDir>/<target> does not exist
it('unpacks rg from a .tar.gz and rg.exe from a .zip, with the licence files and the notice');
// binary bytes equal the fixture's; on POSIX (mode & 0o111) !== 0; COPYING, LICENSE-MIT, UNLICENSE,
// NOTICE.md exist; NOTICE.md contains 'ripgrep 16.0.0'; result is [{ target, file, fetched: true }, …]
it('fetches nothing on a second run');
// fetchArchive is a counting stub: called once per target in run 1, not at all in run 2 (fetched: false)
it('leaves out a target that has no pinned binary');
// hostTarget('linux', 'arm64') === 'linux-arm64'; vendorRipgrep({ targets: ['linux-arm64'], … }) resolves to []
it('reads a tar entry whose name is split between the prefix and name fields');
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/scripts/ripgrep-vendor.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement `scripts/ripgrep-vendor.ts`** to the interface and rules above. `isMain` guard as in `scripts/bundle-build.ts`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/scripts/ripgrep-vendor.test.ts`
Expected: PASS.

- [ ] **Step 5: Run it once against the real release** (needs the network; not part of `npm test`)

Run: `npm run vendor:ripgrep && vendor/ripgrep/linux-x64/rg --version` (on Linux; the host's own folder elsewhere)
Expected: four `fetched` lines, then `ripgrep 16.0.0 (rev 669cb4c755)`. `git status` shows nothing under `vendor/`.

- [ ] **Step 6: Commit**

```bash
git add scripts/ripgrep-vendor.ts tests/scripts/ripgrep-vendor.test.ts package.json package-lock.json .gitignore
git commit -m "feat(bundle): vendor script for the pinned ripgrep release binaries"
```

---

### Task 2: Locator

**Files:**
- Create: `src/storage/ripgrep-locate.ts`
- Create: `tests/storage/ripgrep-locate.test.ts`

**Interfaces:**
- Produces:

```ts
export type RipgrepSource = 'bundled' | 'path';
export interface RipgrepLocation { path: string; source: RipgrepSource; version: string }
export interface RipgrepProbe {
  location: RipgrepLocation | null;
  /** Only when a bundled binary for this platform exists on disk and could not be used. */
  bundledError?: string;
}
export interface LocateRipgrepOptions {
  vendorDir?: string;
  env?: NodeJS.ProcessEnv; // default process.env
  platform?: NodeJS.Platform; // default process.platform
  arch?: string; // default process.arch
  probe?: (file: string) => Promise<string>; // resolves the stdout of `<file> --version`
}
export const RIPGREP_PROBE_TIMEOUT_MS = 10_000;
export function bundledRipgrepCandidates(vendorDir: string, platform: NodeJS.Platform, arch: string): string[];
export async function resolveOnPath(command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string | null>;
export async function locateRipgrep(opts?: LocateRipgrepOptions): Promise<RipgrepProbe>;
```

Rules:

- `bundledRipgrepCandidates` joins with `node:path/win32` when `platform === 'win32'`, else `node:path/posix`: `<vendorDir>/<platform>-<arch>/rg[.exe]`; for `win32` + `arm64` a second candidate `<vendorDir>/win32-x64/rg.exe`.
- `resolveOnPath`: the `PATH` value (on `win32` the key is matched case-insensitively, so `Path` works on a plain object), split on `;` for `win32` and `:` otherwise. Empty and non-absolute entries are skipped; one pair of surrounding double quotes is stripped on `win32`. File name: `<command>.exe` on `win32`, `<command>` elsewhere. The first entry holding a regular file wins (on POSIX it must also pass `fs.access(X_OK)`). Returns an absolute path or `null`.
- `locateRipgrep`: for each bundled candidate that is a regular file: on non-`win32`, add `0o755` if no execute bit is set (a failing `chmod` is ignored); run the probe; accept when the output matches `/^ripgrep (\d+\.\d+\.\d+)/`. Otherwise remember the first failure code and go on. Then `resolveOnPath('rg', …)` and the same probe. Never throws.
- Failure code, in this order: the probe was killed by its timeout → `timeout`; a string `code` on the error → that code (`EACCES`, `ENOEXEC`, `EPERM`, …); a numeric `code` → `exit-<n>`; a `signal` → `signal-<NAME>`; output without the version line → `unexpected-output`; anything else → `unknown`.
- Default probe: `execFile(file, ['--version'], { timeout: RIPGREP_PROBE_TIMEOUT_MS, windowsHide: true })`.

- [ ] **Step 1: Write the failing tests.** Real temp folders; `exe` is `process.platform === 'win32' ? 'rg.exe' : 'rg'`; `ok` is a probe stub resolving `'ripgrep 16.0.0 (rev 0000000000)\n'`.

```ts
describe('bundledRipgrepCandidates', () => {
  it('names one folder per platform and architecture', () => {
    expect(bundledRipgrepCandidates('V', 'win32', 'x64')).toEqual([win32.join('V', 'win32-x64', 'rg.exe')]);
    expect(bundledRipgrepCandidates('V', 'darwin', 'arm64')).toEqual([posix.join('V', 'darwin-arm64', 'rg')]);
    expect(bundledRipgrepCandidates('V', 'linux', 'x64')).toEqual([posix.join('V', 'linux-x64', 'rg')]);
  });
  it('falls back to the x64 binary on Windows on ARM', () => {
    expect(bundledRipgrepCandidates('V', 'win32', 'arm64')).toEqual([
      win32.join('V', 'win32-arm64', 'rg.exe'),
      win32.join('V', 'win32-x64', 'rg.exe'),
    ]);
  });
});
describe('resolveOnPath', () => {
  it('returns the absolute path of the first PATH entry that holds the command');
  it('skips empty and relative entries even when they hold the command'); // '', '.', 'bin'
  it('returns null when no entry holds it');
  it.runIf(process.platform === 'win32')('reads a Path key spelled in any case');
});
describe('locateRipgrep', () => {
  it('prefers the bundled binary over PATH');
  // → { location: { path: <candidate>, source: 'bundled', version: '16.0.0' } }, bundledError undefined
  it('falls back to PATH and reports the code when the bundled binary cannot run');
  // probe rejects for the candidate with Object.assign(new Error('x'), { code: 'EACCES' })
  // → location.source === 'path', bundledError === 'EACCES'
  it('reports timeout when the probe was killed for taking too long'); // { killed: true } → 'timeout'
  it('reports exit-2 for a non-zero exit, signal-SIGKILL for a signal, unexpected-output for other text');
  it('reports nothing when there is no bundled binary for this platform');
  // vendorDir exists, no target folder → bundledError undefined (absent is not failed)
  it('resolves to no location when nothing is found'); // → { location: null }
  it('restores a lost executable bit', async () => {
    // candidate written with mode 0o644; after locateRipgrep the probe was called with it and,
    // if (process.platform !== 'win32'), (stat.mode & 0o111) !== 0
  });
  it('survives a file that is not a program, with the real probe', async () => {
    // candidate holds the text 'not a program'; no probe injected, env PATH: ''
    // → resolves (does not throw); location is null; bundledError is a non-empty string
    //   that contains neither path.sep nor the vendorDir
  });
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/storage/ripgrep-locate.test.ts`
Expected: FAIL, the module does not exist.

- [ ] **Step 3: Implement `src/storage/ripgrep-locate.ts`** to the interface and rules above.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/storage/ripgrep-locate.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/storage/ripgrep-locate.ts tests/storage/ripgrep-locate.test.ts
git commit -m "feat(storage): locate a runnable ripgrep, bundled first, then PATH"
```

---

### Task 3: The adapter spawns by absolute path; one test helper

**Files:**
- Modify: `src/storage/local-fs.ts` (remove `detectRipgrep` at 89–96; `create` at 315–327; the `spawn` call in `searchRipgrep`, about line 1097)
- Create: `tests/helpers/ripgrep.ts`
- Modify: `tests/storage/local-fs-core.test.ts`, `tests/storage/local-fs-nav.test.ts`, `tests/tools/search-manage.test.ts`, `tests/tools/surface.test.ts`, `tests/stdio/stdio-server.test.ts` (each has its own `hasRipgrep()` copy)

**Interfaces:**
- Consumes: `locateRipgrep`, `resolveOnPath`, `RipgrepProbe` (Task 2).
- Produces, in `tests/helpers/ripgrep.ts`:

```ts
/** Absolute path of a real ripgrep for tests: <repo>/vendor/ripgrep first, then PATH; null if none. */
export const TEST_RIPGREP: string | null;
/** What the stdio entry under test (STDIO_ENTRY) will find: the vendor folder next to that entry. */
export const STDIO_RIPGREP: RipgrepProbe;
```

Rules:

- `LocalFSAdapter.create`: `ripgrepPath === undefined` → `(await locateRipgrep()).location?.path ?? null`; a string that is not absolute → `await resolveOnPath(it, process.env, process.platform)`; an absolute string or `null` → as given.
- The `spawn` in `searchRipgrep` adds `windowsHide: true`.
- The helper computes both constants with top-level `await`. When `process.env.BRAINSTEM_REQUIRE_RIPGREP === '1'` and `TEST_RIPGREP` is `null` it throws `BRAINSTEM_REQUIRE_RIPGREP=1 but no runnable ripgrep was found: run "npm run vendor:ripgrep -- --host"` — so CI cannot skip these tests silently. `STDIO_RIPGREP` uses `vendorDir: path.join(path.dirname(STDIO_ENTRY), '..', 'vendor', 'ripgrep')`.
- In the five test files, `hasRipgrep()` becomes `TEST_RIPGREP !== null`, and every place that wants the real binary passes it explicitly: `LocalFSAdapter.create(root, { ripgrepPath: TEST_RIPGREP })` (`local-fs-nav.test.ts:197`, `local-fs-core.test.ts:614` and `:713`), `ripgrepPath: TEST_RIPGREP` (`search-manage.test.ts:211`), `startHarness(undefined, TEST_RIPGREP)` (`surface.test.ts:157`). `stdio-server.test.ts:192` expects `STDIO_RIPGREP.location ? 'ripgrep' : 'builtin'`.
- CI stops installing ripgrep system-wide in Task 6, so nothing may go on relying on `rg` being on `PATH`: check `tests/scale/vault.scale.ts` and `tests/perf/` for that assumption and pass `TEST_RIPGREP` there too.

- [ ] **Step 1: Write the failing tests.** They need a real binary: run `npm run vendor:ripgrep -- --host` first.

In `tests/storage/local-fs-core.test.ts` (it already wraps `spawn` in `spawnMock`):

```ts
describe.skipIf(TEST_RIPGREP === null)('search: how ripgrep is started', () => {
  it('spawns it by absolute path with no console window, even when configured by bare name', async () => {
    // PATH is prefixed with path.dirname(TEST_RIPGREP) for this test and restored in finally
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: 'rg' });
    await vault.write('a.md', 'needle-42\n');
    await expect(vault.search('needle-42')).resolves.toHaveLength(1);
    const [command, , options] = spawnMock.mock.calls.at(-1) ?? [];
    expect(path.isAbsolute(String(command))).toBe(true);
    expect(options).toMatchObject({ windowsHide: true });
  });
  it.runIf(process.platform === 'win32')('never runs an rg.exe that sits in the vault root', async () => {
    // decoy: fs.copyFile(process.execPath, path.join(root, 'rg.exe')) — node.exe exits non-zero on rg's flags
    // same PATH prefix and { ripgrepPath: 'rg' } as above
    // → search('needle-42') resolves with the one real hit (a run of the decoy would reject 'Search failed.')
  });
  it('resolves an unknown bare name to the builtin engine instead of failing later', async () => {
    const vault = await LocalFSAdapter.create(root, { ripgrepPath: 'no-such-ripgrep-binary' });
    expect(vault.capabilities().nativeSearch).toBe(false);
  });
});
```

In `tests/storage/local-fs-nav.test.ts`, inside `describe('search (ripgrep)')`:

```ts
it('finds a note under folders with spaces and non-ASCII letters, same as the JS fallback', async () => {
  // vault root: path.join(await fs.mkdtemp(...), 'vault with spaces é')
  // note 'Proiecte noi/notă de test.md' with the line 'needle-42'
  const viaRg = await (await LocalFSAdapter.create(spaced, { ripgrepPath: TEST_RIPGREP })).search('needle-42');
  const viaJs = await (await LocalFSAdapter.create(spaced, { ripgrepPath: null })).search('needle-42');
  expect(viaRg).toEqual([{ path: 'Proiecte noi/notă de test.md', line: 1, text: 'needle-42' }]);
  expect(viaRg).toEqual(viaJs);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/storage/local-fs-core.test.ts tests/storage/local-fs-nav.test.ts`
Expected: FAIL (bare name passed to `spawn`, no `windowsHide`, helper missing).

- [ ] **Step 3: Implement** the helper, the adapter change and the replacements in the five test files.

- [ ] **Step 4: Run the ripgrep suites with a binary required**

Run: `BRAINSTEM_REQUIRE_RIPGREP=1 npx vitest run tests/storage tests/tools/search-manage.test.ts tests/tools/surface.test.ts tests/stdio/stdio-server.test.ts`
Expected: PASS, no skipped ripgrep test.

- [ ] **Step 5: Run the whole suite without a binary** (move `vendor/` aside, or run on a machine without one)

Run: `npm test`
Expected: PASS, the ripgrep-only tests skipped.

- [ ] **Step 6: Commit**

```bash
git add src/storage/local-fs.ts tests/helpers/ripgrep.ts tests/storage tests/tools tests/stdio
git commit -m "fix(storage): spawn ripgrep by absolute path, never by bare name; no console window on Windows"
```

---

### Task 4: Entry points and `brainstem_ping`

**Files:**
- Modify: `src/stdio-main.ts` (runtime creation at about 310; the ripgrep log lines at 337–348; the deps handed to `createVaultServer`)
- Modify: `src/main.ts` (runtime creation at 101; log lines at 128–137; factory deps)
- Modify: `src/mcp/factory.ts` (`FactoryDeps` at 29–34; ping schema at 88–94; ping output at 162–164)
- Modify: `tests/tools/harness.ts` (optional third parameter `opts?: { ripgrep?: RipgrepProbe }`, forwarded to the factory deps)
- Modify: `tests/tools/surface.test.ts`, `tests/stdio/stdio-server.test.ts`

**Interfaces:**
- Consumes: `locateRipgrep`, `RipgrepProbe` (Task 2); `TEST_RIPGREP`, `STDIO_RIPGREP` (Task 3); `RIPGREP_VERSION` (Task 1, tests only).
- Produces: `FactoryDeps.ripgrep?: RipgrepProbe`, and in the ping output:

```ts
search: {
  regexEngine: 'ripgrep' | 'builtin'; // unchanged
  ripgrep?: { source: 'bundled' | 'path'; version: string }; // when deps.ripgrep.location is set
  bundledRipgrepError?: string; // when deps.ripgrep.bundledError is set
}
```

Rules:

- `src/stdio-main.ts`: `const ripgrep = await locateRipgrep({ vendorDir: path.join(import.meta.dirname, '..', 'vendor', 'ripgrep') });` before `createLocalRuntime`, which gets `ripgrepPath: ripgrep.location?.path ?? null`; the factory deps get `ripgrep`.
- `src/main.ts`: `const ripgrep = await locateRipgrep();` (no vendor folder: `PATH` only), wired the same way.
- Log lines, exact text. Found: `logger.info({ source, version }, 'ripgrep ready')`. Bundled failed: `logger.warn({ reason }, 'the bundled ripgrep could not be run; trying PATH, then the built-in engine')`. None, stdio: `logger.info('ripgrep not available: regex search uses the built-in engine (a subset of the syntax)')`. None, HTTP: the existing line stays.
- `ripgrepAbsentInstructionsNote` and its text stay as they are.
- The ping schema's doc comment on `regexEngine` changes "when `rg` was found on PATH at boot" to "when a runnable ripgrep was found at boot (bundled, or on PATH)".

- [ ] **Step 1: Write the failing tests**

`tests/tools/surface.test.ts`:

```ts
it('brainstem_ping names the ripgrep in use', async () => {
  const h = await startHarness(undefined, TEST_RIPGREP, {
    ripgrep: { location: { path: 'unused', source: 'bundled', version: '16.0.0' } },
  });
  // (skipIf TEST_RIPGREP === null) ping.search toEqual
  // { regexEngine: 'ripgrep', ripgrep: { source: 'bundled', version: '16.0.0' } }
});
it('brainstem_ping carries the reason a bundled ripgrep was not used', async () => {
  const h = await startHarness(undefined, null, { ripgrep: { location: null, bundledError: 'EACCES' } });
  // ping.search toEqual { regexEngine: 'builtin', bundledRipgrepError: 'EACCES' }
});
// the two existing expectations stay exact: { regexEngine: 'builtin' } and { regexEngine: 'ripgrep' }
```

`tests/stdio/stdio-server.test.ts`:

```ts
it('brainstem_ping.search.ripgrep matches what this entry can find', async () => {
  // (search.ripgrep?.source ?? null) === (STDIO_RIPGREP.location?.source ?? null)
});
it.runIf(process.env.BRAINSTEM_EXPECT_BUNDLED_RIPGREP === '1')(
  'the entry under test runs its own bundled ripgrep',
  async () => {
    // seed 'anchored.md' with the line 'abc-anchor'
    // ping.search.ripgrep toEqual { source: 'bundled', version: RIPGREP_VERSION }
    // ping.search.bundledRipgrepError is undefined
    // vault_search({ query: '^abc-anchor', regex: true }) → total 1 (an anchor only works on real ripgrep)
  },
);
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/tools/surface.test.ts tests/stdio/stdio-server.test.ts`
Expected: FAIL (`search.ripgrep` undefined; `startHarness` takes no third parameter).

- [ ] **Step 3: Implement** the wiring, the two output fields (optional in the Zod schema) and the log lines.

- [ ] **Step 4: Run the tests; update any snapshot of the ping output schema they report**

Run: `npx vitest run tests/tools tests/stdio tests/app.test.ts`
Expected: PASS.

- [ ] **Step 5: Check a real start**

Run: `npm run stdio -- --vault <an empty temp folder> < /dev/null`
Expected on stderr: `ripgrep ready` with `source: "bundled"` when `vendor/ripgrep/<host>/` exists, otherwise `source: "path"` or the "not available" line.

- [ ] **Step 6: Commit**

```bash
git add src/stdio-main.ts src/main.ts src/mcp/factory.ts tests/tools tests/stdio
git commit -m "feat(mcp): brainstem_ping says which ripgrep is in use and why a bundled one was not"
```

---

### Task 5: The bundle carries the binaries

**Files:**
- Modify: `scripts/bundle-pack.ts`
- Modify: `scripts/bundle-manifest.ts` (`long_description`, about line 115)
- Create: `tests/scripts/bundle-verify.test.ts`

**Interfaces:**
- Consumes: `vendorRipgrep`, `RIPGREP_ASSETS`, `RIPGREP_VERSION`, `RipgrepAsset` (Task 1).
- Produces: `export async function verifyPackedBundle(mcpbPath: string, assets?: readonly RipgrepAsset[]): Promise<void>` in `scripts/bundle-pack.ts`.

Rules:

- `bundlePack()`, after `bundleBuild()`: `await vendorRipgrep({ vendorDir: path.join(repoRoot, 'vendor', 'ripgrep') })`; remove `bundle/vendor`; copy `vendor/ripgrep` to `bundle/vendor/ripgrep` recursively, leaving out entries whose name starts with a dot.
- After each `mcpb pack`, `verifyPackedBundle` reads the archive's entry names (`unzipSync` with a `filter` that keeps nothing) and throws, naming every missing one, unless it holds `dist/stdio-main.js`, `manifest.json`, `vendor/ripgrep/NOTICE.md` and `vendor/ripgrep/<target>/<binary>` for every asset.
- `BUNDLE_README`: the paragraph that starts "Regex search" is replaced by exactly:

```markdown
Search runs on ripgrep 16.0.0, included in this bundle (`vendor/ripgrep/`: the unmodified official
binaries for Windows x64, macOS arm64 and x64, Linux x64; see `vendor/ripgrep/NOTICE.md`). Where it
cannot run, the server uses `rg` from `PATH` if there is one, else its builtin engine (a reduced
regex syntax) — `brainstem_ping`'s `search` block says which.
```

- Manifest `long_description`: the sentence "Regex search works either way; installing ripgrep (recommended, not required) gives it the full regular-expression syntax and makes it faster." is replaced by "Fast full-text and regex search with the bundled ripgrep: nothing else to install."

- [ ] **Step 1: Write the failing tests** in `tests/scripts/bundle-verify.test.ts`, on archives built with `zipSync` in a temp folder and a one-asset fixture table.

```ts
it('accepts an archive that holds the server, the manifest, the notice and every binary');
it('names every missing entry', async () => {
  // archive without vendor/ripgrep/linux-x64/rg and without vendor/ripgrep/NOTICE.md
  // → rejects.toThrow(/vendor\/ripgrep\/linux-x64\/rg/) and the message also names NOTICE.md
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `npx vitest run tests/scripts/bundle-verify.test.ts`
Expected: FAIL, `verifyPackedBundle` is not exported.

- [ ] **Step 3: Implement** the pack changes and the two texts.

- [ ] **Step 4: Run the tests, then a real pack**

Run: `npx vitest run tests/scripts/bundle-verify.test.ts tests/release && npm run bundle`
Expected: PASS; then `packed brainstem-mcp v… (about 8 MiB)`. `unzip -Z release/brainstem-mcp.mcpb` lists the four binaries, the three POSIX ones with `rwxr-xr-x`.

- [ ] **Step 5: Run the stdio suite against the packed layout**

Run: `BRAINSTEM_EXPECT_BUNDLED_RIPGREP=1 npm run test:bundle`
Expected: PASS, including "the entry under test runs its own bundled ripgrep".

- [ ] **Step 6: Commit**

```bash
git add scripts/bundle-pack.ts scripts/bundle-manifest.ts tests/scripts/bundle-verify.test.ts
git commit -m "feat(bundle): the Claude Desktop bundle carries ripgrep 16.0.0 for four platforms"
```

---

### Task 6: CI proves it on three operating systems

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `package.json` (script `test:ripgrep`)

Rules:

- `package.json`: `"test:ripgrep": "vitest run tests/storage/ripgrep-locate.test.ts tests/storage/local-fs-core.test.ts tests/storage/local-fs-nav.test.ts tests/tools/search-manage.test.ts tests/tools/surface.test.ts tests/stdio/stdio-server.test.ts"`. The environment variable is set by the workflow step, not in the script (no `cross-env`).
- Job `verify`: the `apt-get install -y ripgrep` step becomes `npm run vendor:ripgrep -- --host`, and the `npm test` step gets `env: { BRAINSTEM_REQUIRE_RIPGREP: '1' }` — the binary tested is the binary shipped.
- Job `platforms`: `npm test` stays first and unchanged (the machine as it comes: no ripgrep, the fallback path). Two steps follow it: `npm run vendor:ripgrep -- --host`, then `npm run test:ripgrep` with `BRAINSTEM_REQUIRE_RIPGREP: '1'`. The job comment says both halves.
- Job `bundle`: `npm run test:bundle` gets `BRAINSTEM_EXPECT_BUNDLED_RIPGREP: '1'`. The "attach to the GitHub release" step moves to the new `bundle-release` job; upload and attestation stay.
- New job `bundle-platforms`: `needs: [bundle]`, matrix `os: [ubuntu-latest, macos-latest, windows-latest]`, `fail-fast: false`, `timeout-minutes: 15`. Steps: `git config --global core.autocrlf false`; checkout; setup-node; `npm ci`; `actions/download-artifact@v4` (`name: brainstem-mcp-bundle`, `path: release`); `npx mcpb unpack release/brainstem-mcp.mcpb bundle`; `npx vitest run --config vitest.bundle.config.ts` with `BRAINSTEM_EXPECT_BUNDLED_RIPGREP: '1'`. Not `npm run test:bundle`: that would rebuild the JavaScript and test something other than the artifact. Comment: this proves the packed file's own binary runs after an unpack on each system; it does not prove Claude Desktop's own unpack or macOS quarantine (Task 8). The Intel macOS binary has no runner of its own: a macOS-only step runs `bundle/vendor/ripgrep/darwin-x64/rg` through Rosetta (`arch -x86_64`) on the arm64 runner, which shows it is a valid x86_64 program that starts and searches, still not that it runs on Intel hardware.
- New job `bundle-release`: `needs: [bundle, bundle-platforms]`, `if: startsWith(github.ref, 'refs/tags/v')`, `permissions: contents: write`; downloads the artifact and runs the existing `gh release` step.

- [ ] **Step 1: Make the changes, push the branch, open a draft pull request**

- [ ] **Step 2: Read the run**

Expected: green. In `platforms`, the `test:ripgrep` step reports no skipped ripgrep test on any of the three systems. In `bundle-platforms`, "the entry under test runs its own bundled ripgrep" passes on all three.

This is the first time `searchRipgrep` runs on Windows and macOS at all. Expect real defects there (path separators, the anchored `!/_brainstem/**` glob against the child's working directory, short 8.3 temp folder names). Fix them in the product code with a test. If `never returns matches from inside the reserved _brainstem folder` fails on any system, stop and report: that is a security invariant, not a flaky test.

- [ ] **Step 3: Commit** (with any fixes from step 2 as their own commits)

```bash
git add .github/workflows/ci.yml package.json
git commit -m "ci: run the ripgrep suites and the packed bundle on Linux, macOS and Windows"
```

---

### Task 7: Documentation and release v0.9.0

**Files:**
- Modify: `README.md` (the two "Recommended: install ripgrep" passages, about lines 89–94 and 146; the version line)
- Modify: `AGENTS.md`, `CLAUDE.md`, `SECURITY.md`, `CHANGELOG.md`, `docs/adr/0008-*.md`, `docs/plans/2026-09-21-claude-desktop-integration.md`
- Modify: `package.json`, `package-lock.json` (version)

What each must say:

- `README.md`, bundle section: ripgrep 16.0.0 is included, nothing to install; how to check (`brainstem_ping` → `search.regexEngine`, `search.ripgrep.source`). The install commands stay, moved under the `claude mcp add` / checkout path, with `npm run vendor:ripgrep -- --host` as the alternative. The Docker image is unchanged. The measured table from *Why* replaces the September figures.
- `AGENTS.md`: layout entries for `src/storage/ripgrep-locate.ts`, `scripts/ripgrep-vendor.ts` and the gitignored `vendor/`; commands `npm run vendor:ripgrep` and `npm run test:ripgrep`; the `npm test` comment ("the ripgrep-only tests skip unless `rg` is on `PATH` or `npm run vendor:ripgrep -- --host` has fetched one"); the CI paragraph (three systems, with and without ripgrep, the packed bundle on each). Under *Security invariants*, two lines: ripgrep is spawned by absolute path only, never a bare command name (on Windows a bare name is looked up in the child's working directory, which is the vault, before `PATH`); the bundled binaries are the unmodified official release assets with their archive SHA-256 pinned in `scripts/ripgrep-vendor.ts`. Under *Releasing*, how to move to a newer ripgrep: change `RIPGREP_VERSION`, the four archive names and hashes together (download each asset, hash it, compare with the `.sha256` published next to it), update the pinned-table test, release.
- `CLAUDE.md` line 6: the skip note in the same words as `AGENTS.md`.
- `SECURITY.md`: the bundle contains a third-party executable; where it comes from, how it is pinned, that it runs as the user against the vault folder only, and that a newer ripgrep with a security fix means a new brainstem-mcp release.
- `CHANGELOG.md`, `## [0.9.0] — <date>`: Added (bundled ripgrep; the two `brainstem_ping` fields; `vendor:ripgrep`), Fixed (ripgrep spawned by absolute path; no console window on Windows), Changed (CI).
- ADR 0008: a dated addendum with decisions 1–8 from *Design*, and what Task 8 found.
- The September plan: one line under its "not bundled" decision pointing here.
- Release steps exactly as in `AGENTS.md` → *Releasing*, in one `chore(release): v0.9.0` commit. Tagging and the GitHub release happen after the merge, by the owner or on the owner's request.

- [ ] **Step 1: Write the documentation changes** (the changelog entries go under `## [Unreleased]` for now)

- [ ] **Step 2: Commit the documentation**

```bash
git add README.md AGENTS.md CLAUDE.md SECURITY.md CHANGELOG.md docs
git commit -m "docs: the Claude Desktop bundle carries ripgrep"
```

- [ ] **Step 3: Make the release commit**: `npm version 0.9.0 --no-git-tag-version`, the `## [0.9.0] — <date>` heading and its compare link in `CHANGELOG.md`, the `**v0.9.0 — beta.**` line in `README.md`

- [ ] **Step 4: Verify**

Run: `npm run lint:fix && npm run typecheck && BRAINSTEM_REQUIRE_RIPGREP=1 npm test`
Expected: PASS, including `tests/release/version-consistency.test.ts` and `tests/cli/readme.test.ts`.

- [ ] **Step 5: Commit the release**

```bash
git add package.json package-lock.json CHANGELOG.md README.md
git commit -m "chore(release): v0.9.0"
```

---

### Task 8: Acceptance on real machines (the owner; cannot be automated)

CI cannot show what Claude Desktop itself does when it unpacks a downloaded bundle, nor what macOS does with a file that came from a browser. Before the merge, with the `.mcpb` from the pull request's `brainstem-mcp-bundle` artifact, downloaded through a browser:

- [ ] **Windows 11:** install in Claude Desktop, pick a vault, ask "run brainstem_ping". Expected: `search.regexEngine: "ripgrep"`, `search.ripgrep: { source: "bundled", version: "16.0.0" }`, no `bundledRipgrepError`. Run two searches: no console window flashes, no antivirus prompt.
- [ ] **macOS on Apple Silicon:** the same, and note whether any system dialog about `rg` appears, at install, at start or at the first search.
- [ ] **Decide from the Mac result.** Clean → merge and release. A dialog, or `bundledRipgrepError` set → remove the two `darwin-*` rows from `RIPGREP_ASSETS` (and from the pinned-table test and the texts), so macOS stays on today's behaviour with no dialog, and release; signing and notarising a Mac binary is then a separate decision with its own cost.
- [ ] **Time to ready:** the `ms` in the `ripgrep ready` log line on the first start after install (a cold start on Windows is where antivirus scanning would show).
- [ ] **A cloud file that is online-only, while offline:** a vault holding one; a search must still return its other hits.
- [ ] **CRLF:** a note with `\r\n` line endings, searched with a `$` pattern (regex mode); with the bundled ripgrep the line must be a hit (with its text free of `\r`); the builtin engine does not accept `$` and answers `INVALID_INPUT`.
- [ ] **macOS quarantine:** `xattr -l` on the unpacked `rg`, to record whether a quarantine attribute is present.
- [ ] **Windows with Smart App Control on,** if any colleague has one: does the bundled `rg.exe` run?
- [ ] **Record the result** in the ADR 0008 addendum.

An organisation that restricts Desktop extensions to an allowlist disables bundles installed from a file; that has to be settled first and is independent of this change.

## Out of scope

- Signing or notarising anything.
- Native binaries for Linux arm64 and Windows arm64.
- Reading files in parallel in the builtin engine (measured separately: 3.8 s → 0.9 s on the same vault). Still worth doing for whoever ends up on the fallback; its own change.
- Switching engines in the middle of a session when a binary that passed the probe stops working: a restart re-probes.
- The Docker image.
