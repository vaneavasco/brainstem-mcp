# brainstem-mcp

**Your Obsidian vault as Claude's second brain.** A self-hosted MCP connector that gives claude.ai, Claude mobile, Claude Desktop and Claude Code safe read/write access to your own notes: persistent, local-first memory that lives in your Markdown files, not in someone else's database.

## What it is

A single-user, self-hosted MCP server that turns your Obsidian vault into a personal knowledge base Claude can read and write — from claude.ai web, Claude mobile, Claude Desktop and Claude Code. Your notes stay plain Markdown files on your machine; Claude gets a memory that persists across conversations, and everything it writes shows up in Obsidian as a normal note you can open and edit. It runs entirely in Docker; a Cloudflare tunnel makes it reachable from those Claude surfaces without opening any ports yourself.

30 tools cover the vault the way Obsidian sees it — a knowledge graph of linked notes, not a folder of files: reading and writing notes, sections, frontmatter and attachments; the link/tag graph (backlinks, orphans, hubs); structured queries and recency; safe concurrent edits and multi-note transactions; canvases; templates; daily notes. See "What Claude can do" below.

What it is *not*, so you can compare it fairly:

- **Not a RAG or semantic-search layer.** No embeddings, no vector database; it searches text and structure (links, tags, frontmatter).
- **Not an Obsidian plugin.** Nothing to install inside Obsidian; it works on the vault folder, so it also runs while Obsidian is closed.
- **Not a memory system with its own schema.** No new format, no sidecar database: your vault, as it is.
- **Not a methodology.** PARA, Zettelkasten or no system at all — the conventions live in your vault and in `_brainstem/instructions.md` (see below).
- **Not multi-user.** One owner, one vault, Claude only.

Handing this to someone non-technical — a manager, a marketer, anyone who just wants their notes to work with Claude? Give them **[docs/user-guide.md](docs/user-guide.md)**: what it's for, how to connect, and copy-paste prompts.

## Status

**v0.10.0 — beta.** Built for the owner and technically comfortable colleagues who clone this repo; not (yet) a hosted product.

Verified end-to-end: Linux host · Claude Code · claude.ai web (all tools, via a live quick tunnel) · Docker smoke test in CI.
Implemented but not yet verified by a real run: Claude mobile app · `cloudflare` (token) tunnel mode · Windows and macOS launchers · reconnect after a tunnel restart.
Issues and pull requests are welcome — see `CHANGELOG.md` for what shipped and `SECURITY.md` for reporting vulnerabilities.

## Requirements

- Docker Desktop (Windows/macOS) or Docker Engine + Compose v2 (Linux)
- Node.js 24.x
- git

## Platforms

The whole test suite runs, unmodified, on Linux, macOS and Windows 11 in CI (`platforms` in `.github/workflows/ci.yml`, gating every published image and bundle) — the Docker/tunnel path is Linux-only (that's what the container runs), but the code itself, and `./brainstem stdio` in particular, is exercised on all three.

A vault path is **exact on every platform**, including the two (Windows, and macOS by default) whose filesystem otherwise treats `Notes/x.md` and `notes/x.md` as the same file: reading a path that differs only by letter case from an existing note answers `NOT_FOUND` (with a "did you mean" suggestion) exactly as it would if the file were simply missing, and writing one is refused with `CONFLICT` naming the real path — never a silent read of the wrong file, and never a second index entry for the one file already on disk under a different spelling. This is decided once per boot from the filesystem, not the OS: it costs nothing on a case-sensitive one.

Graceful stop differs by how a platform can even ask a process to stop: SIGTERM (or SIGINT) works everywhere `./brainstem stdio` runs from a shell, but a client's OS-level `kill` on Windows terminates the process at once rather than asking it — there, closing stdin is what a client (Claude Desktop, Claude Code) actually does to disconnect, and it triggers the same orderly shutdown (drain running calls, flush, then exit) as a signal does elsewhere.

## Quick start

```bash
git clone https://github.com/vaneavasco/brainstem-mcp.git
cd brainstem-mcp
./brainstem start
```

Windows: `.\brainstem start`

On Windows, replace `./brainstem` with `.\brainstem` in every command below.

`start` checks your prerequisites and tells you exactly what to install if something is missing. On first run it asks for your Obsidian vault folder and whether you have a Cloudflare tunnel token (see *Stable URL* below — say no to get a quick tunnel instead). Then it starts the stack and prints your connector URL.

Containers come from prebuilt images (`ghcr.io/vaneavasco/brainstem-mcp`, built by CI for the exact commit you checked out), so a first start takes seconds; if no image matches — offline, or local edits — it builds locally instead. `./brainstem start --build` forces a local build.

## Connect Claude

**claude.ai (web or mobile):** Settings → Connectors → *Add custom connector* → paste `<your URL>/mcp` → Connect → type the owner secret → Approve.

**Claude Code:**

```bash
claude mcp add --transport http brainstem <your URL>/mcp
```

then run `/mcp` and authenticate.

The owner secret lives in `.env`. Show it any time with:

```bash
./brainstem secret show
```

## Use it locally, without Docker or a tunnel

On your own machine, Claude Code and Claude Desktop can start the server themselves and talk to it over stdin/stdout — no Docker, no Cloudflare tunnel, no OAuth. The process runs as your own OS user, so it can do nothing to the vault that you couldn't already do yourself with a text editor; the same path policy, size limits and optimistic-concurrency checks protect it from the model either way.

`./brainstem setup --mode local` asks only for your vault folder (no owner secret, no Docker, no tunnel question) and prints the exact line to run:

```bash
claude mcp add brainstem -- /path/to/brainstem stdio
```

A second vault is a second entry with its own name: `claude mcp add brainstem-work -- /path/to/brainstem stdio --vault <path>`. `--vault <path>` overrides `VAULT_PATH` from `.env` if you have one. The index builds in the background so the connection is never blocked on a large vault: tools that need it wait briefly and, if it's still building, say so (`brainstem_ping`'s `index.building`/`index.indexed`/`index.total`); `vault_read` and the daily-note/canvas reads work immediately regardless.

**ripgrep.** `vault_search` works either way: with ripgrep it has the full regular-expression syntax and reads the vault in parallel; without it, a builtin linear-time engine runs instead, with a reduced syntax (the tool's description lists it) on a single thread. At start the server looks for ripgrep once, in this order: a copy bundled next to the server (`vendor/ripgrep/`), then `rg` on `PATH`, then the builtin engine. A candidate counts only if `rg --version` answers before one 10-second deadline for the whole lookup runs out (after a timeout the next place is not tried), and ripgrep is always run by absolute path. The Claude Desktop bundle carries one (see "Claude Desktop" below). A source checkout needs no ripgrep install either (new in 0.11.0; before, it had to be fetched by hand): when `./brainstem stdio` finds none, it downloads the official release 16.0.0 for this machine into `vendor/ripgrep/` (gitignored) before the server starts, and checks the pinned SHA-256 of the archive before anything is unpacked. It writes one line on stderr when the download starts and one when it ends, nothing on stdout. Looking for an existing ripgrep comes first, with its own limit (above); the download is one attempt of at most 10 seconds. A failure never stops the server: it searches with the builtin engine, and no new attempt is made for 24 hours. Set `BRAINSTEM_NO_RIPGREP_FETCH=1` to switch the download off. `./brainstem doctor` says when ripgrep is missing that the next `./brainstem stdio` fetches it, and when the last attempt failed. You can also run the `vendor:ripgrep` script with `--host` by hand (see "For developers"), or install ripgrep yourself as below. The Docker image is unchanged: it uses its own ripgrep from `PATH`. `brainstem_ping` reports which engine is in use: `search.regexEngine` (`ripgrep` or `builtin`) and, when ripgrep is in use, `search.ripgrep` (`source`: `bundled` or `path`, and `version`).

Measured on 2026-12-09 on a real vault of 37,707 notes (read-only stdio server, same queries, p50 of 4-5 runs), builtin engine against ripgrep 16.0.0:

| `vault_search` | builtin engine | ripgrep 16.0.0 |
|---|---|---|
| literal, with hits | 919-984 ms | 11-13 ms |
| literal, no match (whole vault read) | 4,703 ms | 60 ms |
| regex, with hits | 983 ms | 13 ms |
| regex, no match | 4,465 ms | 59 ms |
| literal + `where` narrowing | 1,385 ms | 40 ms |
| literal + `pathPrefix` | 113 ms | 14 ms |

That table was measured with the path order of that release, which is `sort: "path"` today. The default order since 0.11.0, `"relevance"`, counts the matching lines in every candidate note before it returns any: on the search scale test's 40,000 notes of plain prose (one development machine, 2026-12-15), with ripgrep 67 to 68 ms for a rare word and 199 to 268 ms for a word in every note (13 ms in path order, which stops at `limit`); with the builtin engine about 1.2 s either way, reading eight files at a time.

On a vault of a few thousand notes the difference is not noticeable. To install ripgrep yourself instead of vendoring it:

```bash
brew install ripgrep                          # macOS
winget install BurntSushi.ripgrep.MSVC        # Windows
sudo apt install ripgrep                      # Debian/Ubuntu
```

### Where stdio keeps its state

The stdio server splits what it keeps in two places:

- `<vault>/_brainstem/instructions.md` is vault content — the same file the HTTP server reads and seeds, travelling with the vault wherever it's synced (see "Teach Claude your vault's conventions" below).
- Everything that is *this process's own working state* — the `vault_transaction` journal, and the index cache described below — lives in a **machine-local folder**, never inside the vault: `$XDG_STATE_HOME/brainstem/<hash>` or `~/.local/state/brainstem/<hash>` on Linux, `~/Library/Application Support/brainstem/<hash>` on macOS, `%LOCALAPPDATA%\brainstem\State\<hash>` on Windows — `<hash>` is the first 16 hex characters of the SHA-256 of the vault's real (symlink-resolved) path, so two spellings of the same vault share one folder. A vault may live in git or in a folder synced between machines (iCloud Drive, Dropbox, Syncthing), where an in-flight transaction journal or a machine-bound cache would be the wrong thing to sync, upload or merge — this keeps it out. Override the base directory with `BRAINSTEM_STATE_HOME=<absolute path>` in `.env` or the environment; `STATE_DIR` (test/dev-only, see `.env.example`) still overrides the journal's folder directly, same as before this split. **Neither override may resolve inside the vault (or the vault inside it)**: a `BRAINSTEM_STATE_HOME` that would land there is refused at boot (exit 1, one stderr line) before anything is created — tools would otherwise list, read and search the server's own working files; the one exception is `STATE_DIR` set to exactly `<vault>/_brainstem` (the reserved folder, today's dev/test override), which is vault content anyway. If the machine-local state folder already holds a `vault.json` naming a *different* vault than the one now being served (only reachable by hand-pointing one of these overrides at a folder that already belongs to another vault), that's logged as one warning line at boot and the file is left exactly as it was — never silently overwritten. Nothing here bends the vault's own `_brainstem/` reservation: every tool still refuses to list, read, write or search it.

**Several stdio sessions on one vault are normal** — every Claude Code session, and every Claude Desktop restart, starts its own. Each one registers itself at `<local folder>/instances/<pid>.json` (written atomically, and re-written every 60 s so a live, merely-idle process never looks stale) and prunes any entry whose pid is no longer alive, or whose file has gone quiet for more than three heartbeats (180 s) — the portable defence against a crashed server's pid being picked up by an unrelated process later. When another session is already running, the new one logs one line on stderr saying how many, and `brainstem_ping`'s `localPeers` field (stdio only, absent on the HTTP server) shows the live count at any moment. What actually protects a vault written by more than one process at once is unchanged: `expectedHash` turns a colliding write into a `CONFLICT` instead of a lost write, and each process keeps its own in-memory index fresh through its filesystem watcher and periodic reconcile. **One vault per server** is still the design — a Desktop install serves one vault, and a second vault in Claude Code is a second `claude mcp add` entry with its own name (above), not a second vault served by one process.

### The index cache

A fresh index build reads every note. The stdio server starts a new process per session, and the HTTP server does not listen until its index is built, at every restart and every `./brainstem update`. So on the second (and every later) start, both load a **machine-local cache** of the frontmatter index instead of reading the whole vault again (the HTTP server since 0.11.0). Measured on one development machine, on the scale test's 40,000 notes, three runs (2026-12-15): a build without the cache took 3.8 to 4.1 s on worker threads (below) and 11.4 to 11.7 s on one thread; a stdio start from the cache 1.31 to 1.50 s. The HTTP server's start from the cache, until it listens, took 1.70 to 1.74 s in three later runs: its index is ready after 0.92 to 0.99 s, and it then builds the link graph (about 0.75 s at this size) before it listens. In 0.10.0, on the same machine, the build took 19.6 to 21.0 s (the HTTP server listened after it and built the graph in the first call that needed it) and a stdio start from the cache 2.7 to 2.8 s.

**The link graph** (backlinks, orphans, tags, moves) is built once, on the main thread, right after the index is ready, not inside the first call that needs it (since 0.11.0). The HTTP server does this before it listens. The stdio server already answers while its index is built, so there a call that arrives during the graph's build waits for it; a call that was already waiting for the index builds the graph itself.

**Worker threads for the first build.** When at least 2,000 notes have to be read (after the cache's hits), the build reads and parses them on worker threads: up to four, one fewer than the machine's cores. The index is the same either way; if the workers cannot run (their file is missing, one fails or is not ready within 5 s), the build finishes on the main thread. They cost memory while the build runs: on the 40,000 notes above the process peaked at 707 to 716 MiB with four workers, against 369 to 373 MiB on one thread; they stop when the build ends. `VAULT_INDEX_WORKERS` in `.env` or the environment (both servers) sets them: empty or `auto` is that default, `0` turns them off (the right choice for a small host where memory matters more than the start), a number N starts N whatever the vault's size (at most 16). A value it cannot read is the default, with a warning. A start from the cache reads nothing and starts no workers. `brainstem_ping`'s `index.workers` says how many the start's build used (`used`) and whether it fell back to the main thread (`fellBack`).

**The cache is a hint, never a source.** Every entry in it is used only when the file it names has, in *this* boot's own directory listing, exactly the same size and modification time the cache recorded; anything else — changed, new, or simply not in the cache — is read from disk exactly as it would be without one. Saving is deliberately conservative: an entry whose frontmatter holds a number JSON cannot round-trip (`NaN`, `±Infinity`, `-0`, anywhere, even nested) is never written, so a cold and a warm answer can never disagree over one; an entry whose `modifiedAt` is not comfortably older than the save itself (git's own "racily clean" rule, adapted: a file can be rewritten — same size, same coarse mtime — in the instant around a save) is left out too, and is simply read from disk again next boot. The one known blind spot: a file rewritten with the same size and the same modification time *well before* the save that cached it (a coarse filesystem clock, or a tool that deliberately restores both, e.g. `cp -p`/`touch -d`) is served stale until the next background reconcile pass notices something else about it changed, or until it changes size or mtime. This is the same blind spot `FrontmatterIndex.reconcile` already has for its own drift detection — the cache does not attempt to close it.

It lives next to the state folder above but is a **separate** machine-local folder, under a separate env var: `$XDG_CACHE_HOME/brainstem/<hash>` or `~/.cache/brainstem/<hash>` on Linux, `~/Library/Caches/brainstem/<hash>` on macOS, `%LOCALAPPDATA%\brainstem\Cache\<hash>` on Windows (`<hash>` is the same vault key as above), overridable with `BRAINSTEM_CACHE_HOME=<absolute path>`. Like `BRAINSTEM_STATE_HOME`, this may never resolve inside the vault (or the vault inside it) — unlike the state folder that's never fatal: it just means running without a cache, logged as a single warning line, same as any other cache folder that cannot be created or written. It holds one file, `index-v<N>.ndjson` (`N` bumps whenever the index's own shape changes, so an old cache is never read as if it were a new one), one JSON entry per line — read with a splitter that only ever breaks a line on a raw newline byte (never `readline`, which also breaks a line on U+2028/U+2029, characters a note's own path or frontmatter can legitimately contain) and enforces a 4 MiB per-line cap on the way in and the way out, dropping an oversized line's bytes as they arrive rather than buffering them. The whole file is entirely safe to delete at any time — the next boot just does a cold fill and rewrites it. A leftover tmp file from a save that never finished is removed once its writer's pid is no longer alive (any age) or, for a still-alive writer, once it's a day old. `BRAINSTEM_INDEX_CACHE=off` in `.env` or the environment disables it outright, for the same cold-every-time behaviour as before this feature existed. It is saved once after the index becomes ready (only when it was absent, invalid, or more than 1% of notes had to be re-read from disk), at most once an hour while a session keeps running with changes since the last save, and once more on a clean shutdown if anything changed — a shutdown triggered by the client simply vanishing (a broken pipe, not an orderly disconnect) skips that last save for a very large index, so a departed client's session never spends its shutdown window on a write nobody is waiting for. A save that fails (a full disk, a folder that stopped being writable) is logged once, not at every save. `brainstem_ping`'s `index.cache` field (either server) reports this boot's own numbers: `used`, `entriesFromCache`, `entriesRead`, `skipped` (cache lines dropped while loading, for any reason), and `rejected` (the reason, if a cache was found but thrown out whole — a schema or vault mismatch, a corrupt header).

**The HTTP server (Docker)** keeps the cache in a named Docker volume, `brainstem-cache`, mounted at `/cache` (`compose.yaml` sets `BRAINSTEM_CACHE_HOME=/cache`) — never a bind mount next to the vault, where a vault sync could pick it up. Inside the container the vault is always `/vault`, so `compose.yaml` also passes the host's vault path as `BRAINSTEM_CACHE_VAULT_ID`, which is mixed into the cache key: pointing the instance at another vault starts another cache. `/health` says whether this start used it, and nothing more: `vault.indexCache` is `"used"` (this start took entries from the cache), `"built"` (the cache is on but gave this start nothing; it is written now) or `"off"` (`BRAINSTEM_INDEX_CACHE=off`, or a cache folder that could not be used). Stopping the server (`./brainstem down`, `./brainstem update`, a restart) saves the cache when the index changed: the save gets 2 s, after up to 7 s spent letting open requests finish, inside the server's own 10 s shutdown and Docker's 10 s stop grace. A save that does not finish in its 2 s is dropped, and the previous cache file stays as it was (a new file only ever replaces it by rename), so the next start just reads more notes from disk. The first save of a start without a usable cache, which the server waits for before it listens, gets the same 2 s; if it does not finish, the server listens anyway and the hourly save or the next stop writes the cache. `./brainstem down` keeps the volume. To delete the cache, remove the volume: `docker compose --profile tunnel down -v` from the brainstem folder, or, after `./brainstem down`, `docker volume rm <project>_brainstem-cache` (`docker volume ls` shows the name); the next start builds the index from the notes and writes a new one. What it holds, and who can read it, is in [SECURITY.md](SECURITY.md).

### Read-only mode

`./brainstem stdio --read-only` (or `VAULT_READ_ONLY=true` in `.env`, either way in) registers only the tools whose own annotations mark them `readOnlyHint: true` — reading, searching, listing, querying — so nothing that could change a note, a canvas or a file is even offered to the client; `tools/list` doesn't show the rest, and calling one fails as an unknown tool. It's the right default for a connection that should only ever be asked questions, and a safety net for a vault synced between people. `brainstem_ping`'s `readOnly` field and one extra sentence in the connection instructions say when it's on; `/health`'s `vault.readOnly` shows it for the HTTP server too. A read-only boot also writes nothing into the vault on its own (no seeded instructions template, no connection note): the OAuth token store is the one exception, since it isn't vault content.

## Claude Desktop

On macOS and Windows, Claude Desktop can install this server as an extension — an `.mcpb` bundle: the same stdio server as above (no Docker, no tunnel, no Node to install, since Desktop carries its own), packaged as one file.

**New to Obsidian?** You don't need Obsidian installed — a folder is enough, and this server will happily start with an empty one. Once it's installed, start with the "Get started with this vault" prompt (see "Prompts in the + menu" below).

1. Download `brainstem-mcp-X.Y.Z.mcpb` (or the fixed-name `brainstem-mcp.mcpb`, which always points at the latest release) from the [releases page](https://github.com/vaneavasco/brainstem-mcp/releases).
2. In Claude Desktop: **Settings → Extensions → Advanced settings → Install Extension…**, and pick the downloaded file. (A double-click or a drag onto the Extensions page works too, where Desktop offers it.)
3. The install form asks for the **vault folder** (required — any folder works, including an empty one), whether it should be **read-only**, a **timezone** for daily notes (defaults to UTC), a **daily notes folder** (defaults to the vault root), and, for a vault on a network drive only, **Check for changes by scanning (ms)** (`0` is off, the default and right for a folder on this computer; type `2000` to scan every 2 seconds, any value from 250 to 60000). These match `--vault`, `--read-only`, `VAULT_TIMEZONE`, `DAILY_NOTES_FOLDER` and `VAULT_WATCH_POLL_MS` above — the bundle is a wrapper around the same server, not a separate one.
4. Grant the extension's permissions when asked, and it's ready — no restart needed.

**One vault per install.** A second vault means installing the extension again (Desktop treats each install as its own instance) or, on Linux, where Claude Desktop itself is not available (the bundle declares `linux` and carries a Linux x64 ripgrep, but there is no Desktop to install it into), using `claude mcp add` as described above instead.

**Updating** is installing the newer `.mcpb` file; the extension does not update itself.

**Unsigned, at first.** Desktop logs "Installing unsigned extension" and installs anyway; nothing here asks for a password or a secret. To check what you downloaded actually came from this repository's CI, verify the SHA-256 against `SHA256SUMS` in the same release:

```bash
sha256sum -c SHA256SUMS --ignore-missing   # Linux
shasum -a 256 -c SHA256SUMS --ignore-missing  # macOS
```

and, for the stronger check (that it was built by GitHub Actions from this exact commit, not hand-assembled and uploaded), verify the build attestation with the [GitHub CLI](https://cli.github.com/) (version 2.49 or newer: the one in Ubuntu's own repositories is older and does not know the command):

```bash
gh attestation verify brainstem-mcp-X.Y.Z.mcpb --repo vaneavasco/brainstem-mcp
```

**ripgrep is included.** The bundle carries ripgrep 16.0.0 (unmodified official release, for Windows x64, macOS Apple silicon and Intel, and Linux x64; its licence files are in the bundle, and `THIRD-PARTY-LICENSES.txt` holds the licence texts of the packages built into the server, including those the MCP SDK ships pre-bundled inside its own files, and of PCRE2), so there is nothing to install: the full regex syntax, and searches in tens to a few hundred milliseconds on a large vault (figures above). To check, ask Claude to run `brainstem_ping`: `search.regexEngine` should say `ripgrep` and `search.ripgrep.source` should say `bundled`. If the bundled binary could not be run on a machine, search falls back to `rg` on `PATH` and then to the builtin engine (after a timeout `PATH` is not tried: the builtin engine is used at once), and `search.bundledRipgrepError` says why in a short code. The bundle is about 8.0 MB because of this (about 0.6 MB without; 0.11.0 measured, with the index worker file).

### Prompts in the + menu

Claude Desktop lists these under the extension in the conversation's **+** menu — one-click entry points, no need to know a tool name:

| Prompt | What it does |
|---|---|
| Get started with this vault | A plain-words tour of what is in the vault and what Claude can do here; proposes a simple layout if it is empty. |
| Capture a note | Turns a thought, a paste or a meeting into a well-placed note, linked to what it relates to. |
| Today's daily note | Opens today's journal, sums up what is there and adds what you tell it. |
| Weekly review | What changed in the last week, what is open, what needs a decision, what to tidy. |
| Tidy the vault | Finds broken links, notes without frontmatter or tags, near-duplicate tags and orphans; fixes what you confirm. |

## Commands

`./brainstem help <command>` prints the full options for any command below.

### Everyday

| Command | What it does | Example |
|---|---|---|
| `./brainstem start` | Check prerequisites, configure on first run, then start brainstem-mcp | `./brainstem start` |
| `./brainstem up` | Start brainstem-mcp (docker compose up) and wait until it is healthy | `./brainstem up` |
| `./brainstem down` | Stop brainstem-mcp | `./brainstem down` |
| `./brainstem status` | Show configuration, health and container status | `./brainstem status` |
| `./brainstem url` | Print the connector/public URL and check it is reachable | `./brainstem url` |
| `./brainstem logs` | Follow container logs | `./brainstem logs` |
| `./brainstem stdio` | Serve one vault over stdio — no Docker, no tunnel, no OAuth | `./brainstem stdio --vault ~/Documents/Vault` |

### Configuration

| Command | What it does | Example |
|---|---|---|
| `./brainstem setup` | Create or update `.env`: local (stdio) or Docker + tunnel with an owner secret | `./brainstem setup --vault ~/Documents/Vault` |
| `./brainstem secret` | Show or rotate the owner secret | `./brainstem secret show` |
| `./brainstem vault` | Show or switch the vault this instance works on | `./brainstem vault set ~/Documents/Work` |

### Maintenance

| Command | What it does | Example |
|---|---|---|
| `./brainstem update` | Pull the latest version from GitHub, reinstall dependencies and restart | `./brainstem update` |
| `./brainstem doctor` | Check prerequisites and configuration; explain how to fix any issues | `./brainstem doctor` |
| `./brainstem revoke-all` | Revoke all OAuth tokens — every connected client must reconnect | `./brainstem revoke-all` |

### After an update

A release can add tools or arguments. A connected client keeps the tool list it fetched earlier: the server lets it be cached for five minutes, and some clients keep it for their whole session. If Claude does not seem to know an argument the changelog mentions, reconnect the connector (Claude Code: `/mcp` → the connector → Reconnect; claude.ai: Settings → Connectors). Nothing breaks in the meantime: the arguments the client already knows keep working, and results may carry new fields without being rejected.

## Stable URL (recommended)

A quick tunnel's URL changes every time the stack restarts (see below), so for anything beyond trying it out, get a Cloudflare *named* tunnel — free, no domain purchase required if you use a Cloudflare-provided hostname:

1. Cloudflare dashboard → Zero Trust → Networks → Tunnels → create a tunnel, copy its token.
2. Add a **Public Hostname** on that tunnel pointing to `http://app:3000`.
3. Run:
   ```bash
   ./brainstem setup --tunnel-token <token> --public-url https://<your-hostname>
   ./brainstem up
   ```

The URL never changes again, and OAuth tokens survive restarts.

## Quick tunnel caveat

Without a tunnel token, `setup` configures a quick tunnel: a random `*.trycloudflare.com` URL assigned on every start. Whenever the stack restarts (reboot, `docker compose restart`, a crash), the URL changes, existing tokens stop working (401), and **the connector must be removed and re-added** in claude.ai / Claude Code — the URL is part of the connector's identity, this can't be avoided.

`_brainstem/connection.md`, a note written inside your vault, always shows the current URL and the exact reconnect steps — and because it's in the vault, it syncs to your phone too. The app notices the URL change and restarts itself automatically; you don't need to do anything on the server side.

## Teach Claude your vault's conventions

On first start the server seeds `<vault>/_brainstem/instructions.md`. Open it in Obsidian and write, in plain markdown, how Claude should work in *your* vault — where things live, which frontmatter keys you use, what it must never touch. The text is sent to Claude on every new connection (as the MCP server's `instructions`), on top of the built-in guidance; frontmatter and `<!-- HTML comments -->` in that note are not sent. Edits apply to the next connection, no restart needed; it is capped at 12,000 characters.

Until you write something there, Claude also receives a short section that proposes a starter layout and helps someone new to Obsidian — plain-words behaviour, no jargon, and a simple folder structure to propose if the vault is empty. It disappears as soon as the file has a body.

## What Claude can do

### Safe concurrent edits

Every read (`vault_read`, `vault_batch_read`, `vault_daily_note_read`, `vault_outline`) returns a content `hash`. Pass it back as `expectedHash` on a write (`vault_write`, `vault_edit`, `vault_append`, `vault_frontmatter_update`, or moving/deleting a single file): if the note changed since — another Claude session, or you editing it in Obsidian — the call fails with `CONFLICT` and the current hash instead of silently overwriting. To change several notes as one unit, `vault_transaction` (up to 20 ops) applies every op or rolls all of them back, using a journal under `_brainstem/tx/` that is removed once the transaction settles.

### Renames keep links working

`vault_move` rewrites every wikilink, Markdown link and canvas file node elsewhere in the vault that points at the moved note or folder, mirroring Obsidian's "Automatically update internal links". Links whose target is ambiguous are reported, never guessed; pass `updateLinks: false` to restore a plain move with no rewriting. A note that changed while the move ran, or in which two links to the moved note overlap, is left exactly as it was and listed in `failed` (the tool's text names it), never half-rewritten.

### Query your notes

`vault_query` runs Bases-style structured filters (`where`, `tags`, `pathPrefix`, `sort`, `groupBy`) over the in-memory index, with no disk reads; `where` conditions on `contains`/`startsWith` also take an array value ("any of" up to 50 needles), and `nonEmpty` catches a field that's present but empty. `eq`/`in` are link-aware: a frontmatter value written as a wikilink matches its plain name and its full target either way. `sum` (up to 10 field names) totals over *every* match, not just the rows a result can carry, into `sums`/`sumCounted` — per group too with `groupBy`; `groupPrefix` narrows which group keys come back. `format: "columns"` trades one repeated field name per row for a `columns` list plus one `values` array per note, and the whole result (rows or values, groups, column names, hints) stays within 48,000 characters, with `truncated` and a `hint` that says what was cut (and, for `pathPrefix`, when no note exists under it at all) so a wide result never overflows a client. `vault_recent` lists notes by modification time. `vault_tags` lists every tag with counts, or every note carrying one (nested tags included). `vault_links` returns a note's outgoing links, backlinks and embeds, or just `total` with `countOnly: true`; `filter: { pathPrefix }` keeps only backlinks/embeds/unlinked mentions whose source path starts with it (applied before the result caps), so a heavily-linked note can still be checked one folder at a time — `total` reports the filtered counts. `vault_list` returns `folders` (every file under each listed folder, at any depth) and orders `entries` shallowest first, when the listing is cut by the budget, or is a long deep one (deeper than one level, no glob, over 200 entries, with sub-folders); a glob returns the paths themselves, and any other listing that fits is unchanged.

### Sections

`vault_read { section: "Heading > Sub-heading" }` returns just that heading's text instead of the whole note, and `sections: ["Summary", "Decisions"]` returns several headings in one call, in document order. `vault_batch_read` takes the same `sections` (and `maxChars`) for up to 20 notes at once; a note that lacks a heading lists it in `missingSections` instead of failing the batch, and `frontmatter: false` leaves frontmatter out entirely (`frontmatterOmitted: true`) so bodies get that room instead. A path that does not exist gets up to 3 near-miss suggestions (`vault_read`'s message, or `vault_batch_read`'s `suggestions`) when an indexed path matches once a typographic apostrophe, an en/em dash, or letter case is normalised away. `vault_search` returns each hit once, grouped per file in `files` (each file lists its `matches` with `line` and `text`; there is no separate flat list), and `total` is the number of lines returned. The most relevant notes come first (since 0.11.0; until then, path order): `sort` is `"relevance"` (the default: the notes with the most matching lines first, then the most recently modified, then by path), `"recent"` (the most recently modified first, then by path) or `"path"` (the order of earlier releases, unchanged). A ranked search counts the matching lines of every candidate note first, then returns at most 5 lines per note, its first ones, so up to 50 lines (`limit`) come from at least ten notes when that many match; each file then carries `count`, its matching lines, and the result `matchedFiles` and `matchedLines`, everything that matched before any cut (`truncated` is true when a matching line was not returned). Whole-note reads (`vault_read`, `vault_daily_note_read`) declare a result-size hint (`anthropic/maxResultSizeChars`: 200,000) so Claude Code delivers a long note inline instead of saving it to a file. Every result that is a list is bounded at 48,000 characters as the client receives it: a batch (frontmatter included; a short note leaves its share to the long ones), a `vault_query` / `vault_recent` (rows and groups together), a listing, a note's links, the tags: some clients refuse a larger tool result outright, so a cut with `truncated` and a `hint` beats an answer that never arrives. `maxChars` cuts a read earlier, and `vault_query { countOnly: true }` answers "how many" without rows. Some clients (the claude.ai connector among them) never show the model the connection instructions, so the same text — server conventions plus your `_brainstem/instructions.md` — is also the tool `brainstem_guide`, which the entry tools' descriptions point to and which the instructions themselves tell the model to call when they arrive cut short. A read that had to be cut at 120,000 characters says so (`truncated: true`) and carries a `hint`: list the headings with `vault_outline`, read by section, never write the cut text back. `vault_append { heading, position }` writes inside a section instead of at the end of the file, and `unique: true` makes it a no-op (reported as `skipped`) when the section already has a line linking to the same `[[target]]` — different wikilink forms of the same note (a full path, a bare name, a `.md` suffix, an alias) all count as one target — or `unique: "line"` to skip only an identical trimmed line, ignoring links entirely, for bullets that legitimately link the same note more than once. The `append` op of `vault_transaction` takes the same fields, so a note and the reciprocal bullets on the notes it links to go in as one unit. Wikilinks inside frontmatter values count as links (backlinks, graph, rename), as in Obsidian.

### Attachments and file types

`.base` and `.canvas` files are read and written as plain text (YAML/JSON), so Claude can edit their structure directly; `.canvas` also has dedicated tools (`vault_canvas_add_node`, `vault_canvas_update_node`, `vault_canvas_remove`, and more) for editing nodes and edges without hand-rolling JSON. Binary attachments cover Obsidian's full accepted set — images (png/jpeg/gif/webp/avif/bmp/svg), audio (mp3/m4a/ogg/wav/flac/webm/3gp), video (mp4/mov/mkv/ogv/webm) and PDF — capped by `MAX_BINARY_BYTES` in `.env` (default 8 MiB; text writes stay capped at 1 MiB).

### Templates

`vault_create_from_template` renders a template note into a new file, substituting `{{title}}`, `{{date}}`, `{{time}}` (and `{{date:FMT}}`/`{{time:FMT}}` with Moment-style tokens), plus any `{{var}}` placeholders from `vars`. `uniquePrefix: true` prepends a timestamp to the filename, like Obsidian's core Unique Note plugin.

## Vault sync notes

The HTTP server keeps all of its own state inside `<vault>/_brainstem/` (tokens, the connection note, instance info) so that whatever syncs your vault also carries that state to another machine — all but its index cache, a machine-bound hint that stays in a Docker volume (see "The index cache" above). The stdio server is different, on purpose: its own working state (the transaction journal, the index cache) lives outside the vault in a machine-local folder — see "Where stdio keeps its state" and "The index cache" above — while `_brainstem/instructions.md` still travels with the vault either way.

- **Obsidian Sync:** enable *Sync all other types* in the sync settings — plain JSON files are not synced by default, and `_brainstem/state.json` needs to travel.
- **Syncthing / git / Dropbox:** nothing to configure; they sync everything already.
- Run brainstem-mcp on **one machine at a time**. Two instances writing to the same synced vault concurrently is unsupported (the app logs a warning if it detects another live instance, but doesn't prevent it).
- The in-memory index self-heals: a background sweep (`VAULT_RECONCILE_MS` in `.env`, default 5 minutes; `0` disables it, otherwise at least 10 seconds) re-reads any note whose size or modified time drifted from what the index has, and also runs whenever the filesystem watcher itself reports an error (never dropped: at most one pass per 30 seconds, with a trailing pass for a burst) — recovering from watcher events an OS-level queue silently dropped (e.g. thousands of files rewritten in one minute by another tool). A note is dropped from the index only after its absence is confirmed on disk, so a note written while the sweep runs is never lost.
  - The other way round, a note a tool created or moved that another program removes or renames before the watcher has listed its folder (with OS events within 0.1 seconds, in polling mode within one scan) stays in the index until the next sweep, a watcher error, or a later change to that path: until then `vault_query`, `vault_search_frontmatter` and `vault_links` can name a note that `vault_read` answers `NOT_FOUND` for (with `VAULT_RECONCILE_MS=0`, until one of the other two or a restart).
  - `./brainstem status`, `/health` (`vault.reconciledAt`) and `brainstem_ping` (`index.reconciledAt`) show when the index was last checked.
  - `brainstem_ping`'s `index.watch` shows the watcher: `mode` (`events`, or `polling` with `VAULT_WATCH_POLL_MS`), `folders` watched and `failed` (folders it could not watch, whose last listing failed or could not be confirmed, or that hold a sub-folder it could not list yet; such a sub-folder is tried again every 30 seconds). A folder the watcher cannot watch is checked every 30 seconds for created, deleted and edited notes; the timed sweep covers it too.
  - With OS events the watcher holds one watch per folder on Linux and macOS. On Windows one watch on the vault folder serves every folder, so a folder that holds sub-folders can be renamed or moved (in Explorer, by Obsidian or with `vault_move`) while the server runs; Windows refuses that while a watch is open on a folder below it. One watch for the whole vault overflows sooner in a burst of changes: then every folder is listed again and the index reconciles.
  - `failed` reaches `folders` whenever every folder counts: when the vault folder itself is unreachable (renamed away, a drive that went offline), when no folder could be watched at all (for example at the system's limit on watches), and in a small vault also for an ordinary reason (a vault folder whose only sub-folder cannot be listed counts as one of one). Nothing is removed from the index while the vault folder is away, and the count goes back down when the watcher recovers: with OS events it looks again after one second and then every 30 seconds, in polling mode at every scan.
  - On a network or cloud drive, set `VAULT_WATCH_POLL_MS` (in the Claude Desktop extension: the setting **Check for changes by scanning (ms)**; blank or `0` is off): there the system may send no event for a change made from another machine, so with OS events only the timed sweep sees it, up to five minutes later; a timed scan sees every change. (With OS events the watcher also looks at the vault folder's own path every 30 seconds, so a drive that went away, or was mounted again, is noticed.) A polling pass lists every folder and `lstat`s every file: at 40,000 notes on a local disk it takes about a quarter of a second (measured by the scale run on a development machine). A pass starts `VAULT_WATCH_POLL_MS` after the one before it ended, so a change is seen within one period plus one pass: about half a second at that size with the shortest period, 250 ms. On a Docker Desktop bind mount a pass is slower, and that was not measured.
  - A watcher error is logged as one warning line with its error code (`errorCode`) only; when watching resumes, one info line says so.
  - `brainstem_ping` also shows the index's size beside its budget (`index.bytes`, `index.budgetBytes`, `index.overBudget`): the budget is a warning line (one log line when crossed, a warning in `./brainstem status`, `vault.indexOverBudget` in `/health`; nothing is evicted), and the process holds roughly twice `index.bytes` of heap for it — about 3.5 KB of index per long note.
  - On stdio (see above), where the index builds in the background instead of blocking the connection, `brainstem_ping`'s `index.building`/`index.indexed`/`index.total` show how far that build has gotten.

## Security model

- The app's port is published on `127.0.0.1` only (`BIND_ADDRESS` in `.env`, default `127.0.0.1`), so nothing on your network reaches it directly; the tunnel reaches it over the Compose network. Set `BIND_ADDRESS=0.0.0.0` only if you reach the server from another machine without a tunnel (an IPv6 address goes in brackets, e.g. `[::1]`); the CLI's own checks (`up`, `status`, `url`, `doctor`) reach the app on that same address (the health request goes to loopback when it is `0.0.0.0` or `::`; `doctor`'s port check binds on the address as written), and `PORT` still picks the port.
- The HTTP server gives a client 5 minutes to send a whole request; a slower sender is disconnected, while an open response stream (a long-lived SSE stream) is not cut.
- The owner secret gates the consent page for every new client; five wrong attempts lock it for 15 minutes.
- OAuth tokens are stored only as SHA-256 hashes in `_brainstem/state.json`, so a synced copy of that file leaks nothing usable.
- Every new client goes through a consent screen that shows the redirect hostname before granting access — no client is trusted silently.
- Client discovery (Client ID Metadata Documents) is restricted to an allowlist (`claude.ai,claude.com` by default) and fetched with an SSRF-hardened client: no redirects, private/loopback addresses rejected, size and time capped.
- `_brainstem/` is a reserved folder: every tool (list, search, read, write) refuses to touch it, so it's invisible to Claude — however the path is spelled, and also through a link inside the vault that leads there or to the vault root itself (so are hidden folders such as `.obsidian`). Every path operation checks the real location of the whole path, including the part that does not exist yet, and the reserved folder is also recognised by its identity on disk. A name that opens an entry but is not in its folder's listing (a Windows short name, the `NAME~1` shape) is refused, for folders and files, on any disk, typed or reached through a link. Listing, search, the index and the file watcher do not walk into links; a link named as the base folder or inside a named path is followed only when it leads to an ordinary place inside the vault. `SECURITY.md` lists what this does not cover.

## Troubleshooting

- **401 / "needs authentication" right after a restart, in quick-tunnel mode:** expected — the tunnel URL changed. Read `_brainstem/connection.md` in your vault for the new URL and reconnect the connector.
- **"Docker is not running or not installed":** start Docker Desktop (or the Docker daemon on Linux) and rerun the command; `./brainstem doctor` explains exactly what's missing.
- **Locked out of the consent page:** five wrong owner-secret attempts lock it for 15 minutes; check the correct value with `./brainstem secret show`.
- **A client won't reconnect, or you rotated the secret:** `./brainstem revoke-all` forces every client to go through consent again.
- **Something looks wrong in general:** `./brainstem logs` (or `./brainstem logs tunnel` / `./brainstem logs app`) to see what the containers are doing.

## For developers

Working on the code with an AI coding agent? `AGENTS.md` is the project guide it reads (Cursor, Copilot, Codex, …); `CLAUDE.md` imports it for Claude Code.

The launcher (`./brainstem`, `brainstem.cmd`) is a thin wrapper: it checks Node/Docker, installs dependencies, then delegates to the TypeScript CLI.

```bash
npm install
npm test
npm run typecheck && npm run lint
npm run dev                        # run the server directly, without Docker
npm run brainstem -- <command>     # run the CLI without the launcher's checks
npm run docker:smoke               # end-to-end smoke test against the Docker image
npm run vendor:ripgrep -- --host   # fetch the pinned ripgrep 16.0.0 for this machine into vendor/ (gitignored); without --host, all four bundle targets
npm run mcp:call -- --list         # headless OAuth + tool calls against a running instance
```

The launcher reinstalls dependencies only when `package-lock.json` is newer than
`node_modules/.package-lock.json`. It installs the runtime-only tree
(`npm ci --omit=dev`), *except* when it finds `node_modules/.bin/vitest` — the
mark of a developer checkout — in which case it runs a plain `npm ci` so your
devDependencies survive. Set `BRAINSTEM_SKIP_INSTALL=1` to skip the install step
altogether (the launcher tests do this, so a stale lockfile can never rewrite
`node_modules` mid-suite).

**Images.** `./brainstem up` resolves the checked-out commit to the tag CI published (`sha-<7>`), runs `docker compose pull`, and starts without building; a dirty working tree or a failed pull falls back to `docker compose up --build`, which tags the local build `dev`. `--build` skips the registry; `--no-build` never builds (pulls, else reuses the last local build). CI (`publish-images` in `.github/workflows/ci.yml`) pushes `ghcr.io/vaneavasco/brainstem-mcp` and `…/brainstem-mcp-tunnel` for every commit on `main` and every `v*` tag (multi-arch: amd64 + arm64).

See `docs/` for the spec, ADRs and implementation plans.

## License

[MIT](LICENSE)
