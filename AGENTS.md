# AGENTS.md — working on brainstem-mcp

Guide for coding agents (Cursor, Copilot, Codex, Claude Code via `CLAUDE.md`, …) and the humans driving them. Read this before touching code.

## What this is

A **single-user, self-hosted MCP server** that gives Claude read/write access to the owner's Obsidian vault. Node 24 + Express 5 + the official MCP TypeScript SDK 2.0, packaged as two Docker images (app, Cloudflare tunnel) and a TypeScript CLI (`./brainstem …`). It is also its own **OAuth 2.1 authorization server** (owner secret + consent page, PKCE, Client ID Metadata Documents, refresh rotation). Everything the **HTTP server** persists lives as hashed JSON under `<vault>/_brainstem/`, except the machine-local frontmatter-index cache below. The **stdio server** (ADR 0008) splits this: `_brainstem/instructions.md` is vault content and still travels with the vault, but its own working state — the `vault_transaction` journal (`src/storage/local-state.ts`, `BRAINSTEM_STATE_HOME`) and the index cache — lives in a machine-local folder outside the vault, because a vault may be in git or synced between machines where that state would be the wrong thing to carry along. **Both servers** use the frontmatter-index cache (`src/storage/local-cache.ts`, wired by `src/storage/local-cache-wiring.ts`; `BRAINSTEM_CACHE_HOME`, off with `BRAINSTEM_INDEX_CACHE=off`; a *hint, never a source* — validated per entry against the current listing, safe to delete): the stdio server in the OS cache folder, the HTTP server under Docker in the named volume `brainstem-cache` at `/cache`, with the host's vault path mixed into its key (`BRAINSTEM_CACHE_VAULT_ID`, since the vault is `/vault` in every container).

Binding documents, in order of authority:
1. `docs/superpowers/specs/2026-08-28-single-user-local-tunnel-design.md` (core) and `docs/superpowers/specs/2026-08-30-phase-4-vault-graph-and-safety-design.md` (vault graph, safe concurrent writes) — the design specs.
2. `docs/adr/` — decisions (0005 = single-user re-scope; 0006 = vault graph + optimistic concurrency; 0007 = tool contract + index reconcile; 0008 = local stdio server + Claude Desktop bundle, in progress; 0009 = folder watcher, one OS watch per folder, on Windows one recursive OS watch shared by every folder; 0010 = incremental link graph; 0011 = a cold index fill on worker threads, the index cache for the HTTP server, the graph built after the boot; Heroku/Postgres/multi-tenant are **dropped**, not pending).
3. `docs/implementation-plan.md` + `docs/plans/` — phase plans; `docs/reviews/` — adversarial reviews with the open "fix-later" lists.
4. `README.md` — user-facing behaviour; `SECURITY.md`, `CHANGELOG.md`.

## Layout

```
src/app.ts            Express app: /mcp (bearer-gated), /health, auth mount
src/main.ts           boot order: tunnel URL → config → vault runtime → token store → server → notes
src/stdio-main.ts     local (stdio) entrypoint: loadVaultConfig → deferred-index runtime → serveStdio,
                      the same createVaultServer factory main.ts uses; no auth, no HTTP, no tunnel
src/auth/as/          authorization server: metadata, cimd (+net SSRF guard), authorize/consent, token
src/auth/rs/          resource server: bearer token verifier
src/auth/store/       FileTokenStore (JSON; one queue for reads and writes, atomic writes, reload when the file's inode, mtime or size changed)
src/auth/mount.ts     rate limiters, bearer gate, router mounting
src/mcp/factory.ts    McpServer per request; instructions; brainstem_ping, brainstem_guide
src/tools/            the 30 vault_* tools (read/write/search/manage/daily/canvas/analytics/graph/query/tx/template);
                      vault_search is search.ts (registration, `sort: "path"`), search-ranked.ts (the
                      count pass and the ranked order) and search-candidates.ts (filters both share)
src/storage/          LocalFSAdapter, ripgrep-locate.ts (finds a runnable ripgrep: bundled, then PATH, else builtin), path policy (reserved `_brainstem/`), folder-watch (the vault watcher, one OS watch per folder, on Windows one recursive OS watch for the vault: `folder-watch.ts` the public `FolderWatcher` and the wiring; `-core` the job chain and reports, `-tree` the tracked folders, `-look` the reads of folders and the typed check after each, `-root` the vault folder's rule, `-confirm` what a folder is after a read, `-watches` OS watches, `-shared` the one OS watch every folder shares on Windows (a registry at the `WatchDir` seam), `-listing` listings, `-flush` events, `-retry` the retry tick, the vault path check and the polling pass, `-state` the `Folder` types and pure transitions, `-helpers` pure helpers, `-testing` the tests' read-only view), frontmatter, limits, write-gate, transaction,
                      local-state (stdio's machine-local state folder), local-peers (instances/<pid>.json, localPeers),
                      local-cache (the machine-local frontmatter-index cache, both servers),
                      local-cache-wiring (how an entry point turns it on: folder, probe, one warning)
src/vault/            runtime, frontmatter index, note-parse, graph, link-rewrite, query, sections, templates,
                      daily notes, canvas, connection note, instructions, analytics (from the index);
                      index-pool.ts + index-worker.ts: the worker threads a cold fill parses on (ADR 0011)
src/tunnel/           cloudflared supervisor (quick + named modes), public-url file
src/cli/              commander CLI; one file per command in commands/, deps injected;
                      ripgrep-fetch.ts: `./brainstem stdio` fetches the pinned ripgrep for a source checkout
src/vault/safe-regex.ts  the linear-time engine both vault_query's `regex` op and vault_search's
                      JS fallback build on (compileSafeSearch: unanchored, a required-literal
                      prefilter, cannotMatch) — see the module's own doc comment for the syntax
tests/                mirrors src/; tests/tools/harness.ts boots a real server + MCP client
scripts/              ripgrep-vendor.ts (pinned ripgrep release assets + `npm run vendor:ripgrep`),
                      docker-smoke.sh, mcp-call.ts (headless OAuth + tool calls),
                      bundle-build.ts/bundle-manifest.ts/bundle-icon.ts/bundle-pack.ts (the
                      Claude Desktop .mcpb — esbuild bundle, generated manifest, packed release),
                      bundle-licenses.ts (THIRD-PARTY-LICENSES.txt from the inlined packages),
                      licenses/ (PCRE2-LICENCE.md, shipped verbatim in that file)
vendor/               gitignored output of `npm run vendor:ripgrep`: vendor/ripgrep/<platform>-<arch>/rg[.exe];
                      the stdio entry and the bundle both look in vendor/ripgrep next to the entry's folder
bundle/, release/     gitignored output of `npm run bundle`: bundle/ is the unpacked extension
                      (dist/stdio-main.js + dist/index-worker.js beside it + manifest.json + icon +
                      LICENSE/README excerpt +
                      THIRD-PARTY-LICENSES.txt +
                      vendor/ripgrep/: the four binaries, NOTICE.md and the licence files),
                      release/ the packed .mcpb files and SHA256SUMS
```

## Commands

```bash
npm ci                      # dev install (the ./brainstem launcher installs runtime-only)
npm test                    # vitest; the ripgrep-only tests skip unless `rg` is on `PATH` or `npm run vendor:ripgrep -- --host` has fetched one (regex-result tests run either way, against the builtin engine)
npm run vendor:ripgrep      # fetch the pinned ripgrep release for all four bundle targets into vendor/ (`-- --host`: this machine only)
npm run test:ripgrep        # the ripgrep-relevant test files; BRAINSTEM_REQUIRE_RIPGREP=1 makes them fail instead of skip
npm run test:scale          # 40,000-note run: memory, build time, bounded results (about 90 s on one development machine)
npm run typecheck           # tsc --noEmit
npm run lint                # biome check .   (npm run lint:fix to apply)
npm run dev                 # server without Docker, reads .env
npm run stdio -- --vault <path>  # local stdio server without Docker, a tunnel or OAuth
npm run docker:smoke        # end-to-end against the Docker image (needs Docker)
npm run mcp:call -- --list  # authenticate headlessly and call tools on a running instance
npm run bundle:build        # esbuild src/stdio-main.ts + src/vault/index-worker.ts -> bundle/dist/{stdio-main,index-worker}.js
npm run bundle:manifest     # generate bundle/manifest.json + icon.png from package.json + the tool registry
npm run bundle              # fetch ripgrep (vendor/, skipped when up to date) + build + manifest + LICENSE/README + `mcpb validate`/`pack` -> release/*.mcpb, SHA256SUMS
npm run test:bundle         # bundle:build + tests/stdio/** run against the BUNDLED file (vitest.bundle.config.ts)
```

CI (`.github/workflows/ci.yml`) runs typecheck, lint, tests, the 40,000-note scale run, `npm audit --omit=dev --audit-level=moderate`, build, the Docker smoke (`scripts/docker-smoke.sh`, ten steps; CI seeds three notes and sets `VAULT_INDEX_WORKERS=2`, so it also proves from the image that the index fill ran on worker threads and that a restart reads the index cache), the Claude Desktop bundle (build + `test:bundle` with `BRAINSTEM_EXPECT_BUNDLED_RIPGREP=1`, uploaded as an artifact and attested there, in the `bundle` job; the packed `.mcpb` is then unpacked and its stdio suite run on Linux, macOS and Windows, and it is attached to the release on a tag only after those pass; the macOS job also runs the Intel macOS ripgrep once through Rosetta, since no Intel runner exists, which is still not Intel hardware), then publishes images. `npm test` runs on all three systems twice over: as the machine comes (no ripgrep: the fallback path) and, after vendoring the host binary, `npm run test:ripgrep` with `BRAINSTEM_REQUIRE_RIPGREP=1`; the Linux `verify` job runs the whole suite with the vendored binary. A change is not done until CI is green.

## Conventions that will bite you

- **TypeScript runs natively on Node 24** — no build step in dev. `erasableSyntaxOnly` means **no enums, no parameter properties, no namespaces**. Relative imports carry the `.ts` extension. `verbatimModuleSyntax`: use `import type` for types.
- **Biome** formats and lints: 2 spaces, single quotes, semicolons, trailing commas, 100 columns. Run `npm run lint:fix` before committing.
- **Zod 4**, **Vitest 4**, **Express 5** (async handlers are fine), MCP SDK 2.0 packages are `@modelcontextprotocol/server` and `@modelcontextprotocol/client`.
- **TDD is the working style**: write the failing test first, then the code. Tests exercise real behaviour (temp dirs, real HTTP, real MCP client); external processes and the clock are injected through a `deps` object rather than mocked globally. Every `src/cli/commands/*.ts` exports `runX(args, deps)` for that reason.
- **`src/cli/catalog.ts` is the single source of truth for CLI commands**: `--help`, the README command tables and `tests/cli/{catalog,readme}.test.ts` are derived from or checked against it. Add a command there first.
- **Never print, log or commit secrets**: `OWNER_SECRET`, `TUNNEL_TOKEN`, tokens. `.env` is git-ignored on purpose; `*dev-tokens*.json` too.
- **Changing `IndexEntry`'s shape, or how `FrontmatterIndex.entryOf` derives it (`fromNote` and the index's worker threads both use it), means bumping `INDEX_CACHE_SCHEMA`** (next to `IndexEntry` in `src/vault/frontmatter-index.ts`) in the same change — the machine-local index cache (`src/storage/local-cache.ts`, used by both servers: stdio's OS cache folder and the HTTP server's `brainstem-cache` Docker volume) embeds that number in its file name and header, and rejects (deletes, cold-fills) a cache written under any other number. `tests/vault/frontmatter-index.test.ts` snapshots the sorted key list alongside the schema number and fails if they drift apart without a bump.
- **Tests run on Linux, macOS and Windows** (`platforms` in `.github/workflows/ci.yml`, gating every published image and bundle) — a test that only passes on the machine that wrote it shows up there, not here. Concretely:
  - Never hand-write a POSIX absolute path (`/home/u/...`) as a test fixture or expectation; build it with `path.join`/`path.resolve` (or `node:path/posix`/`node:path/win32` directly when the code under test takes an injected `platform` and the test needs to hold it fixed regardless of the machine actually running it) so the same test means the same thing everywhere.
  - Signals are not portable: `SIGTERM` terminates a Windows process at once instead of asking it to stop. Gate a signal-only test with `process.platform === 'win32'` (`it.skipIf`) and say in a comment that the graceful-stop coverage lives in the stdin-close variant next to it instead.
  - File permission bits (`0600`, `0700`, …) don't exist on Windows the way POSIX modes do; skip that one assertion there (`if (process.platform !== 'win32') expect(...)`), not the whole test.
  - Build an `import()` specifier for a path with `pathToFileURL(...).href` (`node:url`), never a bare string — an absolute Windows path is not a valid `file://` URL on its own.
  - A file watcher's own startup is asynchronous: a fixed sleep to "let it finish scanning" is a race a loaded CI runner can lose (on GitHub Actions' macOS runners the native backend once delivered no events at all — a canary that never round-tripped even after retrying, while polling mode, the adapter's `watchPollMs` option, `VAULT_WATCH_POLL_MS` in the environment, did — but that was measured with the previous watcher library, which held one watch per file; with the folder watcher the native tests run and pass on the macOS runner). Wait for a real signal of readiness instead (a canary write-and-observe, retried: `proveWatching` in `tests/helpers/watch-ready.ts`), and put `unsubscribe()`/`close()` in a `finally` — an assertion (or a bounded wait simply finding nothing) throwing before cleanup ran once left a live watch handle open for the rest of a CI job, which hung it for six hours until GitHub's own ceiling killed it. A test that needs real `fs.watch` events calls `skipWithoutFreeWatches` (same helper file) once its watcher is ready, and again after it creates a folder it needs watched: when its own watcher reports folders it could not watch or confirm (`failed` above 0, most often a machine with no free OS watches) it skips itself with that count, except with `CI` set, where it runs and fails as before.
- Conventional Commits (`feat(auth): …`, `fix(cli): …`, `docs: …`, `chore(release): …`).

## Security invariants — do not weaken without an adversarial review

- `_brainstem/` is reserved: every tool refuses to list, read, write or search it, whatever the path is called — another letter case or Unicode form of the name, a Windows short name, or a link that leads there. The name rule is `isReservedName` in `src/storage/path-policy.ts`; where a path really leads is checked in `assertInsideRoot` (`src/storage/local-fs.ts`), which every path operation passes: it judges the real location of the WHOLE path (the part that does not exist yet included), refuses a link that leads to the vault root itself, and also recognises the reserved folder by identity (same device and file number) for disks that do not report real names. Hidden (dot) folders are refused the same ways, except identity. A name that opens an entry but is not in its folder's listing (a Windows short name, the `NAME~1` shape) is refused, for folders and files, on any disk, typed or reached through a link; it was run on a real NTFS disk mounted on Linux, and the Windows cases are in the CI suite. Listing, search, the index and the watcher do not walk into links; a link named as the base folder or inside a named path is followed only when it leads to an ordinary place inside the vault; the watcher and the index's own events do not pass `assertInsideRoot` — the watcher is covered by its own modules, `src/storage/folder-watch*.ts` (it only lists and `lstat`s and never opens a file; it never walks into an entry that is a link, and it confirms every folder, the vault root included, as a real directory with `lstat` after each listing of it and before using what it found there, so a listing made through a link is thrown away (except within a double swap, away and back during one listing, which `SECURITY.md` lists as a limit); a vault root that is not one is kept and retried, never dropped (the first look that shows the vault path is no real directory, gone, a link or a file, marks it lost, and nothing below it is read until a look shows a directory there again); a folder swapped for a link while the server runs is dropped when that folder, or for a swapped ancestor that ancestor, is next listed, and until then paths below it can be reported; it takes new names only from a folder's listing, skips dot names at any depth and the reserved name at the root) and by the index asking the adapter before it adds an attachment. The limits are in `SECURITY.md`.
- OAuth tokens are stored **only as SHA-256 hashes**; the store is safe to sync.
- No client is trusted silently: every new client passes the consent page, gated by the owner secret (constant-time compare, 5 failures ⇒ 15-minute lockout).
- Client ID Metadata Documents are fetched only from the allowlist (`CIMD_ALLOWED_HOSTS`, default `claude.ai,claude.com`) through the pinned, redirect-free, size- and time-capped fetch in `src/auth/as/net.ts`. Do not "simplify" it with plain `fetch`.
- The server spawns ripgrep by absolute path only, never a bare command name: on Windows a bare name is looked up in the child's working directory (the vault) before `PATH`, so a file called `rg.exe` in the vault could be run instead. (`./brainstem doctor` uses the same locator, `src/storage/ripgrep-locate.ts`.) ripgrep is always started with `--no-config`, so a user's ripgrep config file cannot widen a search past the vault (for example `--follow`) or switch the regex engine.
- The bundled ripgrep binaries are the unmodified official release assets, with the archive SHA-256 pinned in `scripts/ripgrep-vendor.ts` and checked before anything is unpacked. The launcher's fetch for a source checkout (`src/cli/ripgrep-fetch.ts`, from `./brainstem stdio`) has no download path of its own: it calls the same `vendorRipgrep`, so the same pinned-hash check runs before anything is unpacked, and a download that finishes after its 10 s deadline is refused before that check and writes nothing.
- The index's worker threads (`src/vault/index-worker.ts`) read notes only through a `LocalFSAdapter` built by `forReading`, never with a bare file read (the worker has no `fs` import), so `assertInsideRoot` and the reserved-folder rules apply in a worker exactly as on the main thread. A pool is started only for an adapter whose `readSpec()` answers (none with injected seams or a subclass), and no worker message carries an absolute path or a raw error text.
- `/mcp` order is fixed: unauthenticated limiter → bearer shape gate → main limiter → handler.
- Consent page: `Referrer-Policy: same-origin` (a `no-referrer` policy makes the form POST arrive with `Origin: null`) and a per-request CSP `form-action` that includes the client's redirect origin (Chrome enforces `form-action` on the post-submit redirect). Both were found by real-browser testing; keep them.
- `PUBLIC_URL_FILE` is honoured only in `TUNNEL_MODE=quick`.
- Optimistic concurrency: mutating tools accept `expectedHash`; a mismatch throws `VaultError('CONFLICT', …)` with the current hash rather than overwriting silently. All mutating calls for a path run inside `WriteGate.withLock` (`src/storage/write-gate.ts`), sorted-path locking so multi-path ops can't deadlock.
- `vault_transaction`'s journal lives under `<stateDir>/tx/<txId>/`: `_brainstem/tx/` (reserved, invisible to every tool) on the HTTP server, the machine-local state folder for stdio (`src/storage/local-state.ts`; never inside the vault). Every byte crossing the journal↔vault boundary moves with `fs.copyFile`, never `fs.rename` (the two can now be on different filesystems — `rename` fails `EXDEV` across devices); a `rename` only ever happens between two paths in the *same* directory (the manifest's own tmp+rename). Pre-image files are write-once (`COPYFILE_EXCL` — never overwritten); `manifest.json`'s `state` (`applying` → `applied`/`rolled-back`) only ever flips via a fresh tmp+rename, never an in-place edit, so a crash mid-write is never mistaken for a committed or reverted transaction. The journal is removed only after that state flip succeeds; a leftover one is a signal for the owner, not something to auto-replay.

## Out of scope (decided, not forgotten)

Multi-tenancy, Google sign-in, Google Drive storage, Postgres, SQLite inside the vault, Dynamic Client Registration, Heroku, a web UI for setup. See ADR 0005 and the spec's "Deferred" section before proposing any of them.

## Releasing

Nothing bumps the version for you. Images are published for every commit on main as `sha-<7>`, so a change can be merged and deployed without a release, and the server then goes on reporting the last released version (it did, across four pull requests that changed the tool surface). **A pull request that adds, removes or changes a tool, an argument or an output field is a release.** The steps, in one `chore(release): vX.Y.Z` commit on the PR's branch:

1. `npm version X.Y.Z --no-git-tag-version` (package.json and package-lock.json).
2. `CHANGELOG.md`: a `## [X.Y.Z] — YYYY-MM-DD` heading under `## [Unreleased]`, and its compare link at the bottom.
3. `README.md`: the `**vX.Y.Z — beta.**` line.
4. After the merge: `git tag vX.Y.Z <merge commit> && git push origin vX.Y.Z` (CI then publishes `vX.Y.Z` and `latest`, and fails if the tag disagrees with package.json), and `gh release create vX.Y.Z` with the changelog section as notes.

`tests/release/version-consistency.test.ts` fails on a half-made release. A running server reports `X.Y.Z+<commit>` (`brainstem_ping`, `/health`), so what is deployed can always be told from what is released.

**Moving to a newer MCP SDK:** the SDK ships some packages (ajv, fast-uri, …) already bundled inside its own files, so esbuild's metafile does not name them; `npm run bundle` finds them from the bundler markers in those files and needs a folder `scripts/licenses/embedded/<name>@<version>/` for each (`@scope+name@version` for scoped ones). If the build fails naming one, run `npm pack <name>@<version>` in a scratch folder, and add that folder with a `package.json` trimmed to name, version, license and repository, and the package's licence files verbatim (`.gitattributes` keeps their line ends untouched); remove folders the build no longer names.

**Moving to a newer ripgrep:** change `RIPGREP_VERSION` and the four archive names and hashes in `scripts/ripgrep-vendor.ts` together (download each asset, hash it, compare with the `.sha256` published next to it on the release page), update `RIPGREP_PCRE2_VERSION` and `scripts/licenses/PCRE2-LICENCE.md` from the matching PCRE2 tag, update the pinned-table test `tests/scripts/ripgrep-vendor.test.ts`, and release. The version is also written out by hand in `README.md` (the ripgrep paragraph, the benchmark table header, the "ripgrep is included" paragraph and the `vendor:ripgrep` line under *For developers*) and `SECURITY.md` (*Bundled ripgrep*); `CHANGELOG.md` entries are history and stay as they were. The bundle's own README text in `scripts/bundle-pack.ts` is derived from `RIPGREP_VERSION`.

## When you finish

`npm run lint:fix && npm run typecheck && npm test`, update `CHANGELOG.md` under *Unreleased* for user-visible changes, keep `README.md` in step with behaviour, and record notable decisions in `docs/adr/` or the relevant plan.
