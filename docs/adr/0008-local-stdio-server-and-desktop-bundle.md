# ADR 0008 — A local stdio server beside the HTTP one, and a Claude Desktop bundle

Date: 2026-09-21 · Status: accepted (implementation in progress; plan: `docs/plans/2026-09-21-claude-desktop-integration.md`)

## Context

ADR 0005 made this a single-user server reached over HTTP through a tunnel, with its own OAuth. Used for a day by its owner on their own machine, that path failed in ways that have nothing to do with the vault: a quick tunnel lost its hostname twice, each time forcing every client to be re-created with a new URL, and a connector's proxy served the previous tool list for hours after a release. A client that starts the server itself and speaks to it over stdin/stdout has none of these parts.

## Decision

**A second entrypoint, `./brainstem stdio`, serves the same tools over stdio**, built from the same factory (`createVaultServer`) through the SDK's `serveStdio`. It is an addition: the HTTP server, its OAuth and the tunnel stay as they are and remain the only way to reach a vault from claude.ai or from another machine.

**It has no authentication.** The process is started by, and runs as, the operating-system user who owns the vault's files; nothing it can do is beyond what that user can already do with a text editor. Everything that protects the vault from the *model* is unchanged: the path policy and the reserved `_brainstem/` folder, size limits, optimistic concurrency, the write gate, bounded results. A stdio bridge to the running HTTP server was considered and rejected for now: it needs a local trust path in the authorization server, which is a security change that deserves its own plan and adversarial review.

**The boot answers at once; the index is built in the background.** A client that starts the server per session cannot wait the 27 seconds a 37,000-note index takes. Tools that read the index wait for it for a bounded time and otherwise answer an error that states the progress; tools that only read a file work from the first second. No tool answers from a half-built index: a count that is quietly too low is the failure this project has spent three ADRs removing.

**State that must not travel stays off the vault.** For the stdio server the transaction journal, and later the index cache, live in a machine-local directory keyed by the vault's real path. This departs from ADR 0005's "everything the server persists lives under `<vault>/_brainstem/`" and keeps its reason: what must travel with the vault (OAuth token hashes, the owner's instructions) still does; what is re-derivable or machine-bound does not, because a vault may be in git or synced between machines, where a 100 MB cache would be rewritten, uploaded and conflicted, and where modification times cannot validate another machine's cache.

**One server per vault remains the design.** Two processes on one vault are tolerated: reads are safe, a colliding write becomes a CONFLICT through `expectedHash`, and each process's index heals through its watcher and reconcile. A cross-process write lock is not built until there is evidence it is needed.

**The Desktop bundle is packaging, not a third server**: an `.mcpb` whose entry point is the stdio server, with the vault folder as its one required setting, built and attached to the release by CI, its version checked against `package.json` like the rest.

## Consequences

- Two ways in must expose the same tools. They do by construction (one factory); a test compares the two tool lists.
- stdout is the protocol. Logging goes to stderr everywhere on this path, and a test reads stdout to prove it.
- The Node version Claude Desktop runs bundles on is not documented. It is measured before the build target is fixed; a CI job pinned to that version keeps it honest.
- macOS and Windows become supported platforms for the first time. The security invariants do not bend for a platform: one that cannot hold them is listed as unsupported.
- An index cache becomes worth building (it was not, for a server that restarts only on deploy); its design is recorded in the plan and deliberately excludes the vault as a location and SQLite as a dependency.

## Amendment (2026-09-21, phase 3 implementation)

"State that must not travel stays off the vault" above is implemented as two separate folders, not stated precisely enough in the original decision to avoid ambiguity: `src/stdio-main.ts` now resolves an `instructionsDir` (`<vault>/_brainstem`, vault content, unchanged) and a `stateDir` (the transaction journal, resolved by the new `src/storage/local-state.ts`, or `STATE_DIR` when explicitly set) separately, where before this phase both were one and the same directory. `resolveLocalStateDir` hashes the vault's *real* path (`fs.realpath`, first 16 hex of its SHA-256) so two spellings or symlinks of one vault share one folder, under `BRAINSTEM_STATE_HOME` or the OS default state directory; it never falls back to the vault or the OS temp dir on failure, which is instead a fatal, one-line stderr error at boot. `src/storage/transaction.ts` needed no change to work across a filesystem boundary: every journal↔vault byte already moved with `fs.copyFile` (never `fs.rename`, which fails `EXDEV` across devices), confirmed by a test that runs the journal against a tmpfs (`/dev/shm`) when available. "Two processes on one vault are tolerated" gained a concrete mechanism: `src/storage/local-peers.ts` tracks `<stateDir>/instances/<pid>.json`, prunes a dead pid on every scan, and backs both a one-line boot log and `brainstem_ping`'s new `localPeers` field (stdio only).

## Amendment (2026-09-21, phase 4 implementation)

The index cache promised above ("becomes worth building... deliberately excludes the vault as a location and SQLite as a dependency") is `src/storage/local-cache.ts`: a third machine-local folder, next to but separate from `stateDir` (own env var `BRAINSTEM_CACHE_HOME`, own OS-default cache directory, same `vaultKey` hashing exported from `local-state.ts` and reused rather than duplicated). It differs from the state folder in one deliberate way: a cache that cannot be created or written is never fatal — the server logs one warning line and runs without it, since (unlike the transaction journal) nothing it holds is load-bearing. `FrontmatterIndex.fill` takes the loaded cache as a hint: an entry is upserted without a disk read only when the current boot's own listing shows the same size and modified time the cache recorded; everything else — changed, new, or absent from the cache — is read exactly as before. `createLocalRuntime`'s `indexCache` option keeps the runtime itself free of path or environment logic. Measured on the 40,000-note scale vault: a cold deferred boot to "index ready" is ~19.7 s, a warm one ~3.5 s (about 5.6x faster, a cache file of ~75 MiB); see the plan's Phase 4 for the fuller numbers and the assertions built from them.

## Addendum (2026-12-09, bundled ripgrep)

September's plan left ripgrep out of the bundle ("a later, measured decision"). It is now measured (37,707-note vault, p50: literal search with hits 919-984 ms builtin against 11-13 ms ripgrep; a search matching nothing 4,703 ms against 60 ms) and decided, in `docs/plans/2026-12-09-bundled-ripgrep.md`:

1. **Source.** The official release assets of `BurntSushi/ripgrep` 16.0.0 (MIT or Unlicense), unmodified; archive SHA-256 pinned in `scripts/ripgrep-vendor.ts` and checked before unpacking, not fetched at build time.
2. **Layout.** `vendor/ripgrep/<platform>-<arch>/rg[.exe]`, the same relative path in a checkout (gitignored) and in the bundle, found from the entry file with `path.join(import.meta.dirname, '..', 'vendor', 'ripgrep')`.
3. **Probe order at startup, once:** bundled binary, then `rg` on `PATH`, then the builtin engine; a candidate counts only if `--version` prints `ripgrep <x.y.z>` within one deadline of 10 seconds shared by the whole probe (after a timeout `PATH` is not tried); the probe never throws.
4. **Absolute paths only**: on Windows a bare name is looked up in the child's working directory (the vault) first.
5. **No console window on Windows** (`windowsHide: true`).
6. **Observable:** `brainstem_ping` `search.ripgrep` (`source`, `version`) and `search.bundledRipgrepError` (a short code, never a path).
7. **Other platforms** (Linux arm64, anything else): no bundled binary, so `PATH` or the builtin engine. Windows on ARM tries `win32-arm64` (not shipped), then `win32-x64` under emulation.
8. **Docker image:** unchanged, it keeps Debian's ripgrep from `PATH`.

**Acceptance is pending and gates the merge** (plan Task 8, run by the owner on real machines). It installs the packed `.mcpb` in Claude Desktop on Windows 11 and on a Mac and checks `brainstem_ping`: `search.regexEngine: "ripgrep"`, `search.ripgrep.source: "bundled"`, version 16.0.0, no `bundledRipgrepError`, and no macOS security dialog. CI cannot show two things: what Claude Desktop does when it unpacks a downloaded bundle, and what macOS does with an unsigned downloaded binary (September's reason for deferring, "Gatekeeper would refuse it", was an assumption nobody had tested). Five more checks are pending with it (none has a result yet): the time to ready on the first start after install (the `ms` in the `ripgrep ready` log line); a vault holding an online-only cloud file while offline (a search must still return its other hits); a note with CRLF line endings searched with a `$` pattern (the owner should see a hit, its text without `\r`; the builtin engine answers `INVALID_INPUT`, as it does for any anchor); `xattr -l` on the unpacked `rg` on macOS, to record whether a quarantine attribute is present; and, if any colleague has one, a Windows machine with Smart App Control on. The decision already taken for a bad outcome on macOS: the two `darwin-*` rows are removed from the pinned table and Mac users stay on the builtin engine, as today.

## Amendment (2026-12-15, v0.11.0: the HTTP server uses the index cache)

"It was not [worth building], for a server that restarts only on deploy" (Consequences, above) no longer holds: the HTTP server restarts at every `./brainstem update`, and on a 40,000-note vault it did not listen for the whole index build. So the HTTP server now uses the same cache as the stdio server; the cache's own rules (a hint, never a source; never inside the vault; the racy window; the schema number) are unchanged.

1. **One sequence for both boots.** `createLocalRuntime` runs one function after the adapter exists: load the cache, fill with its entries, settle, apply the save rules, start the timed save; `close()` saves when the index changed. The deferred (stdio) boot runs it in the background as before; the blocking (HTTP) boot awaits it. `markIndexReady()` is the one point where the index becomes ready in either boot.
2. **One wiring.** `src/storage/local-cache-wiring.ts` is what both entry points call: off with `BRAINSTEM_INDEX_CACHE=off`; the folder from `BRAINSTEM_CACHE_HOME` or the machine default; a write probe at start; a folder that cannot be resolved, created or written means a start without a cache and ONE warning, which names an error code, never a path; a save that fails later is logged once.
3. **Docker.** `compose.yaml` sets `BRAINSTEM_CACHE_HOME=/cache` and mounts a named volume `brainstem-cache` there, not a bind mount (a vault sync must not pick the cache up). The image creates `/cache` with mode `1777` before `USER node`, because compose runs the app as the host's uid; the cache's own folder is `0700`. `./brainstem down` keeps the volume.
4. **The key.** The vault is `/vault` in every container, so `compose.yaml` passes the host's vault path as `BRAINSTEM_CACHE_VAULT_ID`, which is mixed into the cache key when set; unset (stdio), the key is exactly what it was, so existing caches stay valid.
5. **`/health`** (public) gains `vault.indexCache`: `used`, `built` or `off`, nothing more; the counts stay behind the bearer gate in `brainstem_ping`'s `index.cache`.
6. **Stopping.** A stop drains open HTTP exchanges for up to 7 s (`HTTP_DRAIN_MS`) before the runtime closes, so the HTTP server gives its save on close its own 2 s budget (`HTTP_INDEX_CACHE_SAVE_BUDGET_MS`; stdio keeps 5 s), and `close()` waits no longer than the budget even for a save that never settles: drain + budget stays below the 10 s hard exit, which is not above Docker's stop grace (a test reads compose.yaml and keeps that chain). The save the blocking boot waits for before listening has the same 2 s bound. A save that does not fit is dropped; the previous file, only ever replaced by rename, stays.

Measured on the 40,000-note scale vault (`npm run test:scale`, this development machine): the blocking boot took about 12.6 s without the cache and about 1.1 s with it.
