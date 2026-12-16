# Changelog

All notable changes to brainstem-mcp are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

Figures below were measured on one development machine, on the scale test's vault of 40,000
notes (`npm run test:scale`, at least three runs of this release; 0.10.0's three runs on the same
machine), unless an entry names another source.

### Added

- `VAULT_INDEX_WORKERS` (both servers; `compose.yaml` passes it through, `.env.example` lists it):
  the worker threads of the first index build (see *Changed*). Empty or `auto` is the default
  (up to four, one fewer than the machine's cores, when at least 2,000 notes must be read), `0`
  turns them off, a number N starts N workers whatever the vault's size (at most 16; a larger
  number is lowered to 16 with a warning). A value that cannot be read is the default, with a
  warning in the log (and, on the stdio server, in `brainstem_ping`'s `configWarnings`).
- `brainstem_ping` reports `index.workers` (`used`: the workers the start's index build started;
  `fellBack`: some notes were read on the main thread because the workers could not run) whenever
  that build tried worker threads.
- `./brainstem stdio` on a source checkout fetches ripgrep when it finds none: the pinned official
  release for this machine, into `vendor/ripgrep/`, with the archive's SHA-256 checked before
  anything is unpacked. One attempt of at most 10 s (looking for an existing ripgrep comes first,
  with its own limit); one line on stderr when it starts and one when it ends, nothing on stdout. A
  failure never stops the server, which then uses the builtin search engine, and no new attempt
  is made for 24 hours. `BRAINSTEM_NO_RIPGREP_FETCH=1` turns it off. `./brainstem doctor` says,
  when ripgrep is missing, that the next start fetches it, and when the last attempt failed.
  `fflate` moved from the development to the runtime dependencies for it.
- The Docker stack keeps the index cache in a named volume, `brainstem-cache` (mounted at `/cache`;
  the host's vault path is mixed into its key, so another vault starts another cache).
  `./brainstem down` keeps it; `docker compose --profile tunnel down -v` removes it; what it holds
  is in `SECURITY.md`. `BRAINSTEM_INDEX_CACHE=off` in `.env` turns it off.
- `/health` reports `vault.indexCache`: `used` (this start took entries from the cache), `built`
  (the cache is on but gave this start nothing) or `off`.

### Changed

- **`vault_search` returns the most relevant notes first, so its results differ from 0.10.0.**
  New optional argument `sort`: `"relevance"` (the default: the notes with the most matching lines
  first; ties go to the most recently modified, then to the path), `"recent"` (the most recently
  modified first, then the path) or `"path"`. Until now hits came in path order and were cut at
  `limit`, so a broad search returned whichever notes sorted first (in a vault whose paths begin
  with a date, the oldest). `sort: "path"` gives 0.10.0's order and results, unchanged. A ranked
  search counts the matching lines of every candidate first, then returns the lines of the top
  notes, at most 5 per note (its first ones), so 50 lines come from at least ten notes when that
  many match. Ranked results add `count` to each `files` entry (that file's matching lines), and
  `matchedFiles` and `matchedLines` to the result (everything that matched, before any cut);
  `total` is still the number of lines returned, and `truncated` is true whenever a matching line
  was not returned. The hint says what was shown and how it was ranked.
  - The cost of counting first: with ripgrep, a word in every note took 199 to 268 ms ranked
    against 13 ms in path order; a rare word 67 to 68 ms against 60 to 66 ms. Without ripgrep, a
    ranked search reads every candidate file to count its matching lines, eight at a time: about
    1.2 s for 40,000 notes, whether the word is rare or in every note. Before this release, a rare
    word took about 3.8 s there, and a common word 0.3 s, because the search stopped at `limit`
    lines. `sort: "path"` still stops at `limit`. (These figures are from the search scale test's
    own 40,000 notes of plain prose.)
- **`vault_analytics_summary` and `vault_analytics_findings` check every note, so their counts
  differ from 0.10.0 on a vault of more than 2,000 files.** 0.10.0 looked only at the first 2,000
  files for `scannedFiles`, `frontmatter_missing`, `required_frontmatter_missing` and
  `encoding_issues`; `vault_analytics_summary`'s `truncated` is now always `false`
  (`vault_analytics_findings` still sets it when the result size cuts the findings). They read
  from the index instead of reading
  the notes again, with the same finding texts: the first analytics call of a session took 1,754 to
  1,840 ms in 0.10.0 and takes 346 to 387 ms now.
- The first index build reads and parses notes on worker threads: on 40,000 notes it took 19.6 to
  21.0 s in 0.10.0 and takes 3.8 to 4.1 s now, with four workers (11.4 to 11.7 s on the main
  thread alone, with `VAULT_INDEX_WORKERS=0`). **It costs memory:** the process's peak during that
  build is 707 to 716 MiB with the workers, against 369 to 373 MiB on the main thread; the workers
  stop when the build ends, and the finished index holds 2.3% more heap (3,382 against 3,305 bytes
  per note). The workers start only when at least 2,000 notes have to be read (after the index
  cache's hits), so a start from the cache starts none. The index is the same either way; if the
  workers cannot run (their file is missing, one fails or is not ready within 5 s), the build
  finishes on the main thread. Each worker reads through the same path checks as the main thread.
  The Claude Desktop extension carries the workers' file, `dist/index-worker.js`, beside the
  server.
- The HTTP server starts from the index cache the stdio server already used, instead of reading
  every note at each restart and each `./brainstem update`: from the cache it starts listening
  after 1.70 to 1.74 s. Its index is ready after 0.92 to 0.99 s of that; it then builds the link
  graph (about 0.75 s) before it listens. 0.10.0 built the whole index at every start before it
  listened, 19.6 to 21.0 s, and built the graph later, in the first call that needed it. A stop
  saves the cache when the index changed, within 2 s (after up to 7 s for open requests, inside
  the 10 s shutdown); the save a start waits for before listening has the same 2 s. A save that
  does not fit is dropped and the previous cache file stays. For both servers, the warning logged
  when the cache folder cannot be used is now decided at start (a write probe), names an error
  code instead of a path, and a save that fails is logged once instead of at every save.
- A batch read starts all its reads together and a folder listing takes its file stats 32 at a
  time (they ran one after another). One idle reconcile pass took 925 to 996 ms and takes 245 to
  292 ms; a stdio start from the cache took 2.7 to 2.8 s and takes 1.31 to 1.50 s; `vault_list` at
  depth 3 took 759 to 780 ms and takes 436 to 486 ms. Results and their order are unchanged.
- The link graph is built as soon as the index is ready (after the start's cache save, when it
  makes one), not inside the first call that needs it: the first `vault_tags` after a start took
  853 to 967 ms in 0.10.0 and takes 25 to 32 ms. The work is not gone: the build (about 0.75 s at
  40,000 notes) runs on the main thread right after the index is ready, at every start, whether a
  tool needs the graph or not. The HTTP server builds it before it starts listening (see the
  index cache entry above for the time). The stdio server answers while the index is built, so
  there a call that arrives during the graph's build waits for it; a call that was already
  waiting for the index builds the graph itself, as before.
- The link graph holds much less memory, with the same answers in the same order: 1,449 to 1,450
  bytes of heap per note instead of 3,427 (about 58 MB instead of 137 MB at 40,000 notes); with the
  index, 4,754 to 4,832 bytes per note instead of 6,731. `vault_query`'s `backlinks` and
  `backlinkPaths` and `vault_outline`'s backlink count no longer list every backlink to count
  them. **The cost:** the backlinks of a heavily linked note are listed afresh on every call
  instead of being kept after the first: for a note with 160,000 backlinks that is 30 to 38 ms per
  call (once 97 ms) in six runs of this release, where 0.10.0 kept the list after its first call
  (a probe on the commit before this change measured under 1 ms for a repeated call). `vault_links`
  on such a note took 79 to 97 ms in 0.10.0's scale run and takes 90 to 105 ms. **Planning a move
  is slower**, since a plan lists backlinks (six runs of this release against 0.10.0's three;
  before the write lock / under it): for that note 210 to 255 / 227 to 261 ms (195 to 226 / 223
  to 237 before), for an ordinary note 71 to 81 / 32 to 37 ms (69 to 71 / 33 to 35), for a
  folder of 200 notes 81 to 93 / 42 to 48 ms (72 to 75 / 41 to 42). Listing that note's
  backlinks right after a note was added takes about twice as long: 33 to 43 ms (16 to 18).
- Tool definitions are shorter: the repeated `expectedHash` description and the where-operator text
  of `vault_search` are condensed, with no tool or argument changed by it. The text the model gets
  for the tool list went from 37,292 characters (with `sort`) to 34,467, and the whole
  `tools/list` JSON (output schemas included, `sort` and `index.workers` included) is 61,693
  characters, against 64,363 with `sort` before the change.

## [0.10.0] — 2026-12-11

### Added

- `vault_read` and `vault_daily_note_read` declare `_meta["anthropic/maxResultSizeChars"]` (200,000) in
  `tools/list`: Claude Code saves a tool result longer than 50,000 characters to a file unless the
  tool declares it, and a whole-note read can be about 155,000 characters.
- The Claude Desktop extension has a fourth setting, "Check for changes by scanning (ms)"
  (`VAULT_WATCH_POLL_MS` for the local server): for a vault on a network drive, where changes
  made outside Claude can show up late. `0`, the default, is off; the local server brings a
  value outside 250 to 60,000 to the nearest limit with a warning instead of refusing to start.
- `brainstem_ping` reports the vault watcher as `index.watch`: `mode` (`events` or `polling`),
  `folders` tracked, and `failed`, the folders it cannot watch right now, whose last listing
  failed or could not be confirmed, or that hold a sub-folder it could not list yet. `failed`
  equal to `folders` means every folder counts: the vault folder itself is unreachable, no folder
  can be watched at all (for example at the system's watch limit), or, in a small vault, its only
  sub-folder cannot be listed. A
  watcher error is now logged as one warning line with the error's code only, as `errorCode`
  (never a path; at most once per code per reconcile gap), before the index reconciles; when
  watching resumes, one info line says so.

### Changed

- **Affects everyone running the Docker stack:** the app's port is now published on `127.0.0.1`
  only (it was on every interface of the host). Through a tunnel nothing changes. If you reach the
  server from another machine without a tunnel, set `BIND_ADDRESS=0.0.0.0` in `.env` and run
  `./brainstem up` again; an IPv6 address is written in brackets (`[::1]`). `./brainstem up`,
  `status`, `url` and `doctor` reach the app on that address (the health request goes to loopback
  when it is `0.0.0.0` or `::`). `127.0.0.1` is the IPv4 loopback address only, and the port
  answered on IPv6 too before: a client that tries only `::1` for `localhost` no longer connects
  (curl, Node and browsers fall back to IPv4; this case was not run).
- **Breaking:** `vault_search` no longer returns the top-level `matches` list; every hit now comes
  once, grouped per file in `files` (`files[].matches[]` keeps `line` and `text`). The result budget
  measures what is sent, so about twice as many hits fit. A client holding the previous tool list
  may reject search results until it refreshes it.
- The vault watcher now holds one OS watch per folder instead of one per file (a vault of about
  37,700 notes in 76 folders needed about 37,800 watches against a Linux per-user limit of 65,536,
  and macOS opened one file per note); chokidar is no longer a dependency. With `VAULT_WATCH_POLL_MS`
  set, polling is a timed scan of the folders (`0` now means off, as a blank value does; before,
  `0` was refused at start). One scan of 40,000 notes takes about a quarter of a second on a
  local disk.
  - On Windows the watcher holds one watch, on the vault folder, for the whole vault. Windows
    refuses to rename a folder while a watch is open on a folder below it, so with a watch on
    every folder a folder that holds sub-folders could not be moved or renamed while the server
    ran: `vault_move` answered `IO`, and Obsidian's or Explorer's own rename was refused. 0.9.0
    held a watch on every folder too (through chokidar), so it very likely had this as well;
    that was not checked by running it. One watch has one event buffer for the whole vault: a
    burst of changes overflows it sooner than a buffer per folder did, and then every folder is
    listed again and the index reconciles. Linux and macOS keep one watch per folder.
  - A vault folder whose path is gone for a moment (renamed away and back; a drive that takes its
    path with it when it is disconnected, as on macOS and Windows) no longer empties the index:
    the watcher keeps what it knows, reports the error once, and picks the folder up again (with
    OS events it looks again after one second, then every 30 seconds; in polling mode at the next
    pass). A link or a file left at the vault's path is treated the same way: the first look that
    shows the path is not a real folder marks it lost, nothing below it is read from then on, and
    the watcher picks up again when a real folder is back there.
  - Where the path stays behind as an empty folder (a Linux mount point after an unmount) the
    index follows the disk, as before: the notes go, and come back when the drive does. With OS
    events the watcher looks at the vault folder's path every 30 seconds for that case: Linux
    sends no event when a drive is mounted over a watched folder, so without the look the
    watcher would go on watching the empty folder underneath until a restart.
  - A folder it cannot watch (for example at the system's watch limit), or whose watch broke, is
    tried again every 30 seconds and checked meanwhile: notes created, deleted and edited in it
    are reported within those 30 seconds (an edit by its size and modification time, as in
    polling mode), and folders created inside it are tracked. A watch that keeps failing is logged
    once when it fails and once when it works again (code `WATCH_RESUMED`, with one index check),
    not on every retry, however often it breaks. A folder whose listing failed is reported the
    same way, whether the retry or an event's own listing is the one that works again. In polling
    mode a pass that finds the vault folder again, or gets through a folder whose failure it had
    reported, reports the resume once too.
  - A sub-folder that cannot be listed at the moment it is first seen (it answers gone, or is
    found replaced by another of the same name) is remembered by its parent, counted in
    `index.watch.failed`, reported once, and tried again every 30 seconds until it is watched or
    no longer there.
  - With OS events, a folder replaced by another of the same name is noticed: the old content is
    reported deleted, the new content created, and the new folder is watched.
  - With OS events, a rename always has its folder listed again, so a rename the system reports
    with the old name alone, and a case-only rename on a disk that ignores letter case, come out
    as the old name deleted and the new one created. A burst of changes in a large folder lists
    it at most once per coalescing period, however long a listing takes.
  - A folder moved into the vault is read at most 16 notes at a time instead of all at once.
- A write no longer rebuilds the whole link graph: it updates only the notes that changed and the
  links that depend on them (on a 40,000-note vault a write used to cost a full rebuild, and moving
  a folder one per note). Backlinks, unresolved and ambiguous links come back in a stable order:
  by source path, then position in the note. The graph costs more memory than before: about 6.7 KB
  of heap per note with the graph on the 40,000-note scale run (5.8 KB in 0.9.0). It keeps at most
  one previous version of a note changed since its last query, and releases its tables when more
  than 2,000 notes changed in between (a sync client rewriting the vault while the server is idle).
- `vault_move` no longer rebuilds the whole link graph before rewriting links (about 0.9 s on a
  40,000-note vault, under the write lock): it plans from the graph as kept up to date, which a
  test holds equal to a full rebuild. At each of its two plans (before the write lock, and again
  under it) it makes one pass over the index's own links and checks that the graph listed every
  link to what is moved; a link the graph had missed makes it rebuild the graph and plan again,
  so the link is rewritten, and a note that then still cannot be rewritten safely is listed in
  `failed`. On a 40,000-note vault the two plans of an ordinary move take about 0.1 s together;
  for a note that 40,000 notes link to, about 0.45 s, of which 0.25 s under the write lock.

### Fixed

- **`vault_move` could damage a note that was being written at the same moment** (every earlier
  version): it planned its link rewrites before taking the write lock and then replaced text at
  the planned positions in whatever the note held by then, so a note written in between (by
  another tool call or another program) could lose text while the move reported success. A move
  now plans again under its lock, rewrites a note only if it still holds exactly the text the
  plan was made from, and otherwise leaves it as it is and lists it in `failed` with what to do.
- **`vault_move` could damage a note in which one link sits inside another** (every earlier
  version): a Markdown link written inside a wikilink's alias, both pointing at the moved note,
  was rewritten twice over. Such a note is now left as it is and listed in `failed`.
- `vault_move`'s text now names the notes it did not update (up to five, then a count) and points
  at `failed`; some clients show the model only that text.
- `vault_move` no longer rewrites a link that the link index attributes to the moved note but
  that does not resolve to it: such a note is left as it is and listed in `failed`. A moved note
  that another program's save or another tool call had taken out of the index while the move
  ran, and that the move did carry to its new path, is also listed, instead of its links being
  skipped in silence.
- After a folder move, a moved note that a refresh still in flight had taken out of the index is
  read again at once, instead of being missing until the watcher's next event (links to it were
  written with the full path meanwhile).
- `vault_move` of a note to a name that is not Markdown, or of an attachment to a `.md` name,
  left the index as it was before the move in kind (a note entry under a name that is no note,
  or a new note that search and the link graph did not hold) until a restart; the index now
  holds what a fresh build holds. 0.9.0 had this too.
- A link that `vault_move` rewrites is written with its path when its bare name would lead to
  another note; before, it was written bare whenever the bare name led anywhere, which could
  point it at a note of the same name elsewhere when the moved note was out of the index at
  that moment.
- `vault_append` with a heading and the canvas tools (add a node or an edge, update a node,
  remove) no longer overwrite an edit another program made to the file in the moment between
  reading it and writing it back: they answer `CONFLICT`, even when no `expectedHash` was given.
  A caller's `expectedHash` is compared with what the tool itself read, before anything is
  computed from it.
- A watcher event for a note that could not be read at that moment (gone, or not valid text) no
  longer takes out of the index what a tool wrote to, or moved onto, that path while the read
  was under way (the entry was missing until the watcher's next event; 0.9.0 had this too).
- A tool that checks a note's hash before writing it (a move's link rewrites, the canvas tools,
  `vault_append` at a heading, a write, move or delete with `expectedHash`,
  `vault_create_from_template`) answered `INTERNAL: unexpected error` when the file could not be
  read at that moment (another program holding it, no permission). It now answers
  `IO: Could not read <path>.`, and a move lists that note in `failed` and goes on with the others.
- A `vault_write` of text that starts with a byte order mark answered a hash that no read of the
  note reproduces, so that hash failed as `expectedHash` on the next write (`CONFLICT`; every
  earlier version). A write now answers the content and hash a read of the file gives; the file
  itself holds what was written.
- A `vault_search` whose results are cut and that has hits now carries a `hint`, as a search with
  no hits already did: it names what cut the result (the `limit`, the result size or the scan
  limit) and how to narrow the search.
- A note changed while the server was starting, after the index was filled and before the
  watcher was ready, could stay stale until the first timed check five minutes later: the server
  now checks the index once more as soon as the watcher has finished its first scan.
- The OAuth state file is no longer rewritten when a step changes nothing: the ten-minute sweep
  of an idle server with nothing expired, a token request with an unknown authorization code, and
  revoking an already revoked family each rewrote it in the synced vault.
- The local (stdio) server no longer exits when it cannot write its instance file at start (a
  locked folder, an antivirus program holding the file): it logs one warning and goes on.
- A log line for a failed operation now shows the error's code (for example `ENOSPC`) as
  `errorCode`. Before, every error code was printed as `[REDACTED]`: the logger hides every field
  named `code`, so that an OAuth code can never be logged, and that rule also hid error codes.
  Only a code shaped like an identifier (capitals, digits, underscores) is shown.
- The HTTP server had no limit on the time to receive a request (`requestTimeout` was 0, with a
  comment claiming it protected long responses; it never did, it only limits receiving the
  request). It is now Node's default of 5 minutes, so a client that sends a request very slowly
  (a very large upload over a slow link, for example) is disconnected; an open response stream
  (SSE) is not cut by it.

### Security

- A reused authorization code now revokes the tokens issued from it (OAuth 2.1): when a code that
  was already exchanged is presented again with the right client, redirect URI, PKCE verifier and
  resource, every token of the first exchange is revoked and the request gets `invalid_grant`. A
  second request without the right verifier (or client, redirect URI, resource) only gets
  `invalid_grant` and ends nothing, so seeing a code is not enough to close the owner's session. A
  used code is kept until it expires (60 s) so a second presentation can be recognised; the state
  file keeps its 0.9.0 format.
- The token store could lose a write when a request read it between two writes (every earlier
  release), which could drop a revocation or a freshly issued token. Fixed: every read and write
  now runs through one queue, and every grant (code exchange, refresh rotation, consent approval)
  is a single step, so two requests at once cannot undo each other. The price: the check of a
  bearer token waits for the writes queued before it, so a write that hangs (a vault on a network
  share that stopped answering) holds every `/mcp` request until it ends; `SECURITY.md` lists
  this with the store's other limits.

## [0.9.0] — 2026-12-10

### Security

- The reserved folder and hidden folders could be reached through a path that was not spelled
  that way: on Windows by the folder's 8.3 short name, which any tool call could type (confirmed
  on a Windows machine: read, list, search, and a file created inside `_brainstem/`); on any
  system through a link inside the vault that points there; and an on-disk folder named
  `_brainstem` in another letter case was treated as an ordinary folder. All three are now
  refused: the name is reserved in every spelling, and every path operation checks where the
  whole path really leads, including the part that does not exist yet; a link that leads to the
  vault root itself is refused too, and the reserved folder is also recognised by its identity
  (device and file number) on disks that do not report real names (confirmed on an NTFS disk mounted on Linux; Docker Desktop on Windows itself was not run). A name that opens an entry but is not in its folder's listing (a Windows short name, the `NAME~1` shape) is refused, for folders and files, on any disk, typed or reached through a link; it was run on a real NTFS disk mounted on Linux, and the Windows cases are in the CI suite. Affects every earlier version. Behaviour that changes: on Windows a path typed by a short name is refused even when it names an ordinary folder or file; a top-level folder named
  like `_brainstem` in any letter case is invisible to the tools; a link inside the vault that
  leads into a hidden folder no longer works through the tools (a link to an ordinary folder works
  as before).
- Runtime dependencies moved past their published advisories (`npm audit --omit=dev
  --audit-level=moderate` is clean again):
  - `@modelcontextprotocol/server` and `/core` 2.0.0 to 2.4.0 (GHSA-jm63-cq47-j5jp,
    GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq, GHSA-f897-62hf-6gxq), `/node` 2.0.0 to 2.1.2
    (GHSA-f897-62hf-6gxq), `/express` 2.0.0 to 2.0.2 (GHSA-rvq5-wwqv-78pq), and `/client`
    (development only) 2.0.0 to 2.4.0.
  - `body-parser` 2.3.0 to 2.4.0 (GHSA-27r3-jxmh-p828), `proxy-addr` 2.0.7 to 2.0.8
    (GHSA-jqcg-44mw-7w3h), `qs` 6.16.0 to 6.17.1 (GHSA-6pq8-jhm2-2vcw), `zod` 4.4.3 to 4.6.7
    (GHSA-mrhx-c7xc-m3w5; the minimum is now `^4.6.6`).
  - `hono` 4.13.5 to 4.13.24 (GHSA-hxh3-vqpv-xpqv, GHSA-5r4p-p66f-jhc7, GHSA-4m76-xfj5-7975,
    GHSA-h7mg-cq63-vhpq, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-3gg2-335m-rxc6) and
    `@hono/node-server` 1.19.17 to 2.1.11 (GHSA-rmxm-3fg6-px4f, GHSA-jpvv-r467-5p4w).
- A tool call whose arguments hold more than 10,000 array elements and object members in total
  (nested values included: an array inside a frontmatter value counts element by element) is
  refused before its schema is checked (the SDK's `maxToolInputElements`, GHSA-46jr-4wx8-v453),
  so a small body of a million tiny elements can no longer make validation work through all of
  them. The largest real inputs (20 paths, 20 operations, 20 notes) hold a few hundred at most; the one
  legitimate input the bound does refuse is a single frontmatter value that is a list of more
  than about ten thousand items.
- The stdio server still answers the calls already running when its input ends: the newer SDK's
  stdio transport would have dropped them, so the server now feeds it through a pass-through, and
  a read error on stdin ends the server in order as before.

### Added

- **The Claude Desktop bundle carries `THIRD-PARTY-LICENSES.txt`**, generated when it is packed
  from the npm packages the build inlined, including those the MCP SDK ships pre-bundled inside
  its own files (their licence texts and licences), plus ripgrep's
  section with the PCRE2 10.45 licence text; the pack check requires it.
- **The Claude Desktop bundle carries ripgrep 16.0.0** (unmodified official release assets for
  Windows x64, macOS Apple silicon and Intel, Linux x64; licence files and a `NOTICE.md` packed
  with them), so `vault_search` has the full regex syntax and answers in tens of milliseconds
  with nothing to install. On a 37,707-note vault (2026-12-09, p50): literal search with hits
  919-984 ms to 11-13 ms, a search matching nothing 4,703 ms to 60 ms. The packed bundle grows
  from about 0.43 MB to about 7.8 MB. The server looks for ripgrep once at start: bundled, then
  `rg` on `PATH`, then the builtin engine; the candidates must answer `--version` within one
  deadline of 10 seconds for the whole check, and after a timeout `PATH` is not tried.
  CI runs each binary where a runner exists; the Intel macOS one is run once through Rosetta on
  the Apple silicon runner, which is not Intel hardware.
- `brainstem_ping` gains `search.ripgrep` (`source`: `bundled` or `path`, and `version`) when
  ripgrep is in use, and `search.bundledRipgrepError` (a short code, never a path) when a bundled
  binary exists for the platform but could not be run.
- `npm run vendor:ripgrep` (`-- --host` for this machine only) fetches the pinned release into the
  gitignored `vendor/ripgrep/`, checking each archive's SHA-256 before unpacking; a checkout that
  has run it reports `search.ripgrep.source: "bundled"` too. `npm run test:ripgrep` runs the
  ripgrep-relevant tests.

### Fixed

- The server (and the CLI and the build scripts) started through a path that contains a symlinked
  folder did nothing and said nothing; it now starts.
- ripgrep is now spawned by absolute path, never by a bare command name (on Windows a bare name is
  looked up in the child's working directory, the vault, before `PATH`).
- No console window flashes on Windows when ripgrep runs (`windowsHide`).
- `./brainstem` finds its own folder without the external `dirname`, so a missing Node.js is still reported when `PATH` holds neither (bash 5.3 stopped the launcher on its first line instead).
- The ripgrep check at start has one deadline of 10 seconds for the whole of it, not 10 seconds per candidate: a bundled binary that hangs can no longer hold the server's start for 20 seconds or more, and a candidate that ignores the first stop signal is abandoned instead of waited for.
- ripgrep is always started with `--no-config`: a user's `RIPGREP_CONFIG_PATH` file (for example one with `--follow`, which reads through symlinks out of the vault, or `--pcre2`) can no longer change a search.
- A file ripgrep cannot read (a cloud-sync placeholder that is offline, a file another program holds locked) no longer fails the whole search: the other matches are returned, as the builtin engine does.
- A malformed regular expression is reported as `INVALID_INPUT` with ripgrep's own explanation, as the builtin engine does, instead of `Search failed.`; the builtin engine's message no longer tells extension users to install ripgrep.
- On Windows a `PATH` entry without a drive (`\tools`) is no longer searched for ripgrep: only a drive letter or a UNC root qualifies.
- The bundle is assembled from the pinned ripgrep files only, and a packed bundle without the three licence files is refused.
- A folder that cannot be read no longer fails or empties a search or a listing: below the folder asked for it is skipped (ripgrep and the builtin engine alike; a listing still shows it as a folder), and when it is the folder asked for itself the error is `Could not read folder <path>.`, on both engines, without the vault's location on the disk.
- With ripgrep, `$` and `^` in a regex search now match on notes with Windows (`\r\n`) line ends, and the returned line has no `\r`; before, `$` silently never matched there (a pattern that names `\r` itself, such as `end\r?$`, is searched as before). A pattern ripgrep refuses for a literal newline (`\n`) is reported as `INVALID_INPUT`, not `Search failed.`.
- The start-up log is truthful about ripgrep: after a bundled binary times out it says the built-in engine is used (PATH is not tried), and an `rg` on `PATH` that exists but cannot be run is now logged once, as a warning with a short reason code.
- `./brainstem doctor` looks for ripgrep the way the server does (the copy in `vendor/` first, then `PATH`) and says which it found.
- `npm run vendor:ripgrep` restores a missing licence or NOTICE file on a re-run, even when the binary is already in place.
- Four tools carried the wrong annotations. `vault_edit` (hints: not destructive, not idempotent) replaces and removes existing text, and `vault_transaction` (hints: destructive, idempotent) can append, move and delete: both are now destructive and not idempotent. `vault_canvas_add_node` and `vault_canvas_add_edge` (hints: destructive, idempotent) only add, and without an `id` every call adds another: both are now not destructive and not idempotent. A client that repeats idempotent calls after a dropped connection could have applied an append inside a transaction, or added a canvas node, twice.

### Changed

- The server's instructions now say, near the top, that `brainstem_guide` returns all of them (the owner's text included) when a client cuts long instructions short.
- In the tool schemas a value that may be null is now written `"type": ["string", "null"]`
  instead of `"anyOf": [{"type": "string"}, {"type": "null"}]` (same meaning), in four places:
  `brainstem_ping` (`index.reconciledAt`), `vault_links` (`outgoing[].resolvedPath`),
  `vault_move` (`hash`) and `vault_search_frontmatter` (`equals`, string, number or boolean).
  Requests with a `2026-07-28` protocol version must now send the `MCP-Protocol-Version` header
  (the SDK answers `400`/`-32020` otherwise); clients that follow the protocol already do.
- CI runs the ripgrep suites and the packed bundle on Linux, macOS and Windows; the stdio suite is
  run against the unpacked `.mcpb` on each, and the release attaches the bundle only after that
  passes. The Docker image is unchanged.
- CI jobs run with read-only repository permissions unless they publish; the Docker build context leaves out `vendor/`, `bundle/` and `release/`.

## [0.8.0] — 2026-09-22

For colleagues who install the bundle on a folder and don't know Obsidian: a plain-words tour and
four other one-click entry points, and guidance that proposes a starter layout until the owner
writes their own conventions.

### Added

- **Five MCP prompts** (`prompts/list` + `prompts/get`, `src/mcp/prompts.ts`): `get_started`,
  `capture`, `daily_note`, `weekly_review` and `tidy_up`. Claude Desktop lists them in the
  conversation's "+" menu under the extension, so someone new to Obsidian has a one-click way in
  without knowing a tool name. Read-only mode registers only `get_started` and `weekly_review`,
  the same split `readOnlyHint` makes for tools. This touches the tool/prompt surface common to
  both the HTTP server and the bundle, and is included in the generated Claude Desktop manifest.
- **A "vault without owner instructions" section** (`src/vault/instructions.ts`): while the owner
  has written nothing into `_brainstem/instructions.md`, the instructions Claude receives on every
  connection also propose a plain-words starter layout (`inbox/`, `projects/`, `people/`,
  `attachments/`, daily notes, frontmatter conventions) and ask Claude to behave accordingly —
  no jargon, use the vault's features on the owner's behalf. It disappears the moment the owner
  writes their own text. Same common surface as above: the HTTP server and the bundle both send it.

## [0.7.1] — 2026-09-22

What the first real install of the bundle, on Windows 11, taught: a typed setting must never
stop the server.

### Fixed (stdio)

- **A wrong optional setting in the install form no longer stops the server.** The first
  install on Windows 11 typed `EEST` as the timezone; the server refused to start before its
  first byte, which Claude Desktop showed as "connection closed during the server/discover
  probe". An invalid timezone, daily-notes folder or format now falls back to its default, with
  a warning in the log and in `brainstem_ping` (`configWarnings`). The vault folder and the
  read-only flag stay strict. The HTTP server keeps refusing an invalid `.env`, which `setup`
  writes and validates. The form's timezone field says what it accepts (a region/city name, not
  an abbreviation).

## [0.7.0] — 2026-09-22

The Claude Desktop bundle: `brainstem-mcp-0.7.0.mcpb` on the release page, one file that
installs the stdio server on macOS and Windows 11 with no Docker, no tunnel and no secret.
Regex search works without ripgrep. The whole suite now runs on Linux, macOS and Windows, which
found and fixed platform defects in the vault paths, the file watcher and the file renames.
Phases 5 and 6 of the Claude Desktop integration plan.

Phase 6 of the Claude Desktop integration plan: the whole test suite now runs on Linux, macOS
and Windows 11 in CI (`platforms` in `.github/workflows/ci.yml`), which found the two defects
below — both apply everywhere, not only on the platforms that surfaced them.

### Fixed (both)

- **A vault path is exact on every platform.** On a case-insensitive filesystem (Windows, and
  macOS by default) reading a path that differed only by letter case from an existing note
  silently returned the wrong note's content, and writing one silently overwrote it under a
  second index entry. `LocalFSAdapter` now detects, once per boot, whether the vault's
  filesystem folds letter case (zero cost when it doesn't — the common case in CI and in Docker)
  and, when it does, treats a case-only near-miss the same way every platform already treats a
  genuinely missing file: `NOT_FOUND` with a "did you mean" suggestion for a read, `CONFLICT`
  naming the real path for a write that would create or overwrite. `src/storage/local-fs.ts`;
  `caseInsensitive`/`realpathNative` adapter options exist so the check can be exercised on any
  CI runner regardless of what its own filesystem does.
- **`vault_delete` of a folder could fail on Windows** with a bare `IO` error — a rename into
  `.trash/` racing a handle the file watcher still held open inside it. Every rename this server
  makes (a delete, a move, and the tmp-to-real rename behind every write) now retries a few times
  with a short backoff on `EPERM`/`EBUSY`/`EACCES` before giving up; a folder delete that still
  can't rename falls back to a verified copy-then-remove (copy everything, verify the copy, only
  then remove the original — never the other order). `src/storage/local-fs.ts`.

- **A FIFO, socket or device named like a note no longer freezes the server on macOS.** There,
  unlike on Linux, resolving or watching such a path opens it, and opening a FIFO blocks until a
  writer comes: the containment check every operation runs, the case check above, and the file
  watcher each did so. None of the three touches anything that is not a plain file or a folder
  now. (Found by the macOS leg of the suite, three runs in a row.)
- **A note deleted, moved or rewritten by a tool can no longer be overwritten in the index by
  the file watcher.** On macOS a rename reaches the watcher as a change; its refresh had read the note
  before the move and wrote it back after the tool's own removal. A refresh that began before
  such a removal or write now discards its result. (Found by the macOS leg of the suite: the
  first as a resurrected deleted note, the second as a rewritten note keeping its old links.)
- **`VAULT_READ_ONLY` is read in every usual spelling** (`true`/`false`, `1`/`0`, `yes`/`no`,
  `on`/`off`, any case; empty means not set), because an install form substitutes a boolean into
  the environment in a spelling nothing documents, and a server that refuses to start over `True`
  would be the installer's first experience of it.

### Changed

- `platforms` (the three-OS suite above) is now required for `publish-images`: an image is never
  published from a commit whose tests didn't pass on Windows and macOS, not only Linux.
  `.github/workflows/ci.yml`.

### Added (stdio)

- **Regex search no longer needs ripgrep.** `vault_search({ regex: true })` used to throw
  `UNSUPPORTED` ("the Docker image has it") when `rg` wasn't on `PATH` — wrong for a bundle or a
  bare `stdio` install. It now falls back to a builtin linear-time regex engine
  (`compileSafeSearch` in `src/vault/safe-regex.ts`, the same Thompson-NFA machinery `vault_query`'s
  `regex` condition already used, extended with unanchored search and a `caseSensitive` option) —
  a reduced syntax (literals, `.`, character classes, `* + ? {m,n}`, alternation, grouping; no
  anchors, lookaround or backreferences), rejecting anything else with `INVALID_INPUT` naming the
  construct. Ripgrep is recommended, not required: installed, it's still used (full syntax,
  faster); either way, `brainstem_ping` gains `search.regexEngine: 'ripgrep' | 'builtin'`, the
  `vault_search` description says which syntax applies, and the `initialize` instructions gain one
  sentence when ripgrep is absent. `src/storage/local-fs.ts`, `src/vault/safe-regex.ts`,
  `src/vault/instructions.ts`, `src/mcp/factory.ts`, `src/tools/search.ts`; `./brainstem doctor`
  and the README name the install line per platform.
- **The builtin regex engine got a required-literal prefilter and a faster hot path.**
  `compileSafeSearch` now derives, from the pattern's own AST, a set of literal substrings of
  which at least one must appear in any matching line — ripgrep's own trick, in miniature (a run
  of adjacent literal characters anywhere in the pattern, or the union of every branch of a
  top-level alternation whose branches all have their own requirement; `null`, safely, when
  neither applies). `LocalFSAdapter.searchJs` uses it to reject a whole file with one
  `String.includes` scan before ever splitting it into lines, and `find()` uses it on each line
  before running the NFA at all. A ~400-pattern fuzz test
  (`tests/vault/safe-regex.test.ts`) proves the prefilter is sound (never rejects a line the NFA
  would actually match). Separately, `find()`'s thread lists are now two reusable pairs of
  parallel `Int32Array`s (state index, start offset), ping-ponged by swapping which is "current"
  instead of allocating a new array every character, and `variantsOf` (case-fold lookup) is
  memoized. Measured on a generated 40,000-note vault
  (`tests/scale/regex-search.scale.ts`, a new scale test): well-filtered patterns (a literal, an
  email-like pattern, the invoice/receipt example) went from ~10–12 s to ~4.5 s, now dominated by
  this machine's raw file-read I/O for 40,000 files (~3.5 s of that alone) rather than by the
  regex engine; a pattern with no derivable literal (`(a+)+b`, deliberately chosen to stay
  catastrophic for a backtracking engine) is unaffected by the prefilter, as expected, and stays
  linear. `src/vault/safe-regex.ts`.
- **A Claude Desktop bundle.** `npm run bundle` esbuild-bundles `src/stdio-main.ts` into one file
  (`bundle/dist/stdio-main.js`, ~2.0 MB unpacked; no Express, tunnel supervisor, CLI or
  authorization-server code — `tests/bundle/build.test.ts` proves it), generates
  `bundle/manifest.json` (MCPB 0.3) and an icon, and packs
  `release/brainstem-mcp-X.Y.Z.mcpb` (plus a fixed-name copy and `SHA256SUMS`) with `mcpb
  pack` — about 0.40 MiB packed. The install form asks for the vault folder (required), read-only,
  timezone and a daily-notes folder; the manifest's `tools` list is generated from the real tool
  registry so it cannot drift. `npm run test:bundle` runs the same `tests/stdio/**` suite that
  proves the source against the packed file. New CI job `bundle` (needs `verify`, `platforms`)
  builds and tests it on every push and PR, uploads it as an artifact, and — on a `v*` tag —
  attaches it to that tag's GitHub release (created as a draft if needed) with a build-provenance
  attestation. README gains a "Claude Desktop" section with install and verification steps.
  `scripts/bundle-build.ts`, `scripts/bundle-manifest.ts`, `scripts/bundle-icon.ts`,
  `scripts/bundle-pack.ts`, `vitest.bundle.config.ts`, `.github/workflows/ci.yml`.

## [0.6.0] — 2026-09-21

The stdio server becomes something a colleague can be given: a read-only mode, a setup that
needs no Docker, working state kept on the machine instead of in the vault, and a start that
takes seconds on a large vault. Phases 3 and 4 of the Claude Desktop integration plan.

### Added (stdio)

- A machine-local cache of the frontmatter index, so the second (and every later) start on a
  large vault is ready in a few seconds instead of rebuilding it from scratch: measured on a
  40,000-note vault, a cold deferred boot to "index ready" took ~19.7 s (including a ~0.4 s
  cache save), a warm one ~3.5 s (about 5.6x faster), for a ~75 MiB cache file. New module
  `src/storage/local-cache.ts` resolves a machine-local folder per vault (same vault-key hashing
  as `local-state.ts`, a separate folder under a separate env var: `~/.cache/brainstem` on Linux,
  `~/Library/Caches/brainstem` on macOS, `%LOCALAPPDATA%\brainstem\Cache` on Windows, overridable
  with `BRAINSTEM_CACHE_HOME`), holding one file (`index-v<N>.ndjson`, one JSON entry per line,
  written atomically). **The cache is a hint, never a source**: an entry is used only when the
  file's size and modification time, in the current boot's own listing, exactly match what was
  cached; everything else is read from disk exactly as before. At save time an entry is left out
  of the cache — always simply read from disk again at the next boot, never written stale — in
  three cases: its frontmatter holds a number JSON cannot round-trip (`NaN`, `±Infinity`, `-0`,
  anywhere, even nested); its `modifiedAt` is not comfortably older than the save itself (git's
  own "racily clean" rule, adapted — a file can be rewritten, same size and same coarse mtime, in
  the instant around a save); or its serialized line would exceed the 4 MiB per-line cap the
  reader also enforces. A save that had to leave just-modified entries out (after a fresh import
  that is every entry) is repeated once, four seconds later, so a server that stays up leaves a
  complete cache behind. The one known blind spot — a file rewritten with the same size and the
  same modification time comfortably before the save that cached it — is the same one the
  index's own background reconcile pass already accepts (a tool that *restores* an old mtime onto
  a same-size file, e.g. `cp -p`/`touch -d`, is indistinguishable from an untouched one to either).
  The reader never uses `readline` (it also breaks a JSON line on U+2028/U+2029, which a note's
  own path or frontmatter can legitimately contain): its own byte-level splitter enforces the
  same 4 MiB line cap, dropping an oversized line's bytes as they arrive rather than buffering
  them, and tolerates CRLF. Saved once after the index becomes ready (when the cache was absent,
  invalid, or more than 1% of notes had to be re-read), at most once an hour while a session runs
  with unsaved changes, and once more on a clean shutdown if anything changed — a shutdown
  triggered by the client simply vanishing skips that last save above a size where it would no
  longer reliably fit in the shutdown window. Never resolves inside the vault, or the vault
  inside it, either: a `BRAINSTEM_CACHE_HOME` that would land the cache folder inside the vault
  (or the vault inside the cache base) just means running without a cache, logged as a single
  warning line — like any other cache folder that cannot be created or written, this is never
  fatal. A leftover tmp file from a save that never finished is removed once its writer's pid is
  no longer alive (any age) or, for a still-alive writer, once it's a day old. `BRAINSTEM_INDEX_CACHE=off`
  disables the cache outright. `brainstem_ping`'s `index.cache` field (stdio only) reports this
  boot's own `used`/`entriesFromCache`/`entriesRead`/`skipped` (lines dropped while loading, any
  reason)/`rejected`. Only the stdio server uses it; the HTTP server's blocking boot has no need
  of it.
- `./brainstem setup` asks first how Claude will reach the vault: locally on this machine
  (`--mode local`) or from claude.ai through a tunnel (`--mode tunnel`, today's flow — the
  default when the flag is absent and the run is non-interactive, so no existing script needs
  to change). Local mode asks only for the vault folder, writes `VAULT_PATH` into `.env` and
  leaves every other key untouched (an install can be switched between modes, or used as both:
  the HTTP settings survive), needs no Docker and generates no owner secret. It prints the
  ready-to-paste `claude mcp add brainstem -- <abs path>/brainstem stdio` line, with the
  absolute path of the launcher for this platform (`brainstem.cmd` on Windows) — quoted (POSIX
  single quotes, Windows double quotes) whenever that path holds anything a shell would otherwise
  split on, such as a space.
- `.env` heals a duplicated key on the next write instead of quietly drifting from what it reads
  back: `setup`, `./brainstem vault set` and `./brainstem secret rotate` all write the new value
  at the *last* occurrence of a repeated key and remove every earlier line defining the same key,
  printing `removed a duplicate <KEY> line` for each (key names only — never a value, so a
  duplicated `OWNER_SECRET`/`TUNNEL_TOKEN` line never leaks one into the output). An
  `export KEY=value` line is read and rewritten the same as `KEY=value`.
- The launchers (`brainstem`, `brainstem.cmd`) no longer require Docker for `setup` either — it
  asks first, and local mode needs none. The tunnel branch of `setup` itself now checks for
  Docker, with the same message the launcher used to print.
- The stdio server now keeps its own working state (the `vault_transaction` journal today, an
  index cache later) in a machine-local folder, never inside the vault — a vault may live in git
  or in a folder synced between machines, where that state would be the wrong thing to sync,
  upload or merge. New module `src/storage/local-state.ts` resolves it per vault (keyed by the
  vault's real path) under the OS's state directory (`~/.local/state/brainstem` on Linux,
  `~/Library/Application Support/brainstem` on macOS, `%LOCALAPPDATA%\brainstem\State` on
  Windows), overridable with `BRAINSTEM_STATE_HOME`; `_brainstem/instructions.md` is vault
  content and keeps travelling with the vault as before. Neither `BRAINSTEM_STATE_HOME` nor the
  test/dev-only `STATE_DIR` may resolve inside the vault, or the vault inside them — refused at
  boot (exit 1, one stderr line naming the offending setting) before anything is created there;
  the sole exception is `STATE_DIR` set to exactly `<vault>/_brainstem`, already vault content. A
  `vault.json` found naming a different vault than the one now being served is logged once (both
  paths) and left untouched. `src/storage/transaction.ts` already moved every byte across the
  journal↔vault boundary with `fs.copyFile` (never `fs.rename`, which fails `EXDEV` across
  filesystems), so the journal now living on a different filesystem than the vault needed no
  change there — proven by a test that runs it against a tmpfs (`/dev/shm`) when one is
  available. Several stdio sessions on one vault, on one machine, are recorded at
  `<local folder>/instances/<pid>.json` (`src/storage/local-peers.ts`), written atomically and
  re-written (heartbeated) every 60 s: an entry counts as a live peer only when its pid is alive
  *and* its file's mtime is under three heartbeats old (the portable defence against a crashed
  server's pid being reused later); a dead pid's entry, or one that's simply gone quiet that
  long, is pruned, a new session logs one line when others are already running, and
  `brainstem_ping` gains `localPeers` (stdio only, counted at call time — absent on the HTTP
  server).

### Added (both)

- Read-only mode: `VAULT_READ_ONLY=true` in `.env`, or `./brainstem stdio --read-only` (the flag
  wins over the env), registers only the tools whose own annotations declare `readOnlyHint: true`
  — decided at registration time from that annotation, never a separate hand-maintained list, so
  it cannot drift from the tool list. A tool left out is not merely refused: `tools/list` never
  shows it, and calling it fails as an unknown tool. `brainstem_ping` and `/health`'s `vault` both
  gain a `readOnly` boolean, and a read-only connection's `instructions` gain one sentence saying
  so. A read-only boot also writes nothing into the vault on its own — no seeded
  `_brainstem/instructions.md`, no `connection.md`, no instance heartbeat file — the OAuth token
  store is the one exception, since it is server state, not vault content.
  The stdio server then also serves a folder it has no write permission on.

## [0.5.0] — 2026-09-21

A second way in: the same tools over stdin/stdout, for Claude Code (and, later, a Claude Desktop
bundle) on the machine that holds the vault. The HTTP server, OAuth and the tunnel are unchanged,
except where noted (**both**).

### Added (stdio)

- `./brainstem stdio [--vault <path>]`: a second, local way in, built from the same tool factory
  as the HTTP server, so both expose the same tools by construction. No Docker, no Cloudflare
  tunnel, no OAuth: the process runs as the OS user who owns the vault's files, and the path
  policy, size limits and optimistic concurrency apply as for every other client.
  `claude mcp add brainstem -- /path/to/brainstem stdio` connects it from Claude Code. The vault
  comes from `--vault` or from the install's `.env` (`VAULT_PATH`); a folder that does not exist
  is refused, never created. The launchers (`brainstem`, `brainstem.cmd`) no longer require
  Docker for `stdio`, `--help` or `--version`, and write their own messages to stderr (stdout
  belongs to the protocol).
- The stdio server answers at once and builds its index in the background. `vault_read`,
  `vault_daily_note_read`, `vault_daily_note_path` and `vault_canvas_read` never read the index
  and work from the first second; every other tool waits for it (up to 45 s, under the 60 s a
  client waits by default) and otherwise answers `INDEX_BUILDING: N of M notes indexed so far`.
  No tool ever answers from a half-built index: it is ready only after a reconcile pass against
  the disk has succeeded (retried after 1, 2, 4, 8 and 16 s; if none succeeds the tools answer
  `INDEX_ERROR`).
- The stdio server never outlives its client, and never drops work it accepted. It stops when
  stdin ends or closes, when stdout or stderr fails (a client that was killed), on a transport
  error, on SIGTERM and on SIGINT. Stopping is orderly: the calls already running finish and are
  answered, calls read together with the disconnect are still run (the intake closes after
  250 ms in which nothing new started, and one second after the stop began at the latest), a
  call still waiting for the index gets two more seconds, and anything later is answered
  `SHUTTING_DOWN` and not started. A stop during the index build does not wait for the build.

### Added (both)

- `brainstem_ping`'s `index` gains `building`, `indexed` and `total` (how far a background build
  has gotten; `building: false` on the HTTP server, whose index is built before it listens) and
  `unreadable`: the notes on disk that could not be read (no permission, a lock held by another
  program, not UTF-8). The figure follows the disk: it falls when a note becomes readable or is
  deleted, and rises when one stops being readable.

### Fixed (both)

- One file the operating system refuses to read no longer stops the whole index from being
  built, nor the HTTP server from starting: the read fails for that note alone, it is counted in
  `unreadable`, and the rest is indexed.
- A FIFO, socket or device inside the vault is refused by every read (`INVALID_INPUT: … is not a
  regular file`) instead of being opened: reading one never ends, and two such reads starved
  every other file read in the process.

## [0.4.1] — 2026-09-21

### Added

- `vault_search_frontmatter` takes `pathPrefix` (hits under one folder, at a folder boundary, as
  in `vault_query`) and returns `total`. A reader who wanted one year of a field got 417 of 678
  vault-wide hits, 42,000 characters, before switching tools.

### Fixed

- `./brainstem up` could print a quick-tunnel URL that was already dead: when the same `up`
  recreated the tunnel, the app stayed healthy on the previous hostname for a few seconds and
  two agreeing health polls were taken for a settled URL. `up` now also requires the URL the app
  serves to be the one the tunnel itself reports, and when the two never agree it says what each
  side reports and exits 1 instead of printing a connector URL it could not confirm.
- `qs` 6.16.0 (two moderate advisories, reached through Express). CI now stops at a moderate
  advisory in a runtime dependency; it stopped only at high, so this one went unnoticed.

## [0.4.0] — 2026-09-21

### Added

- `vault_query` takes `format: "columns"`: a `columns` name list plus one `values` array per
  note, instead of repeating every field name on every row; the same rows in roughly 40% fewer
  characters. Found running a few hundred selected rows through a client that refused the
  result outright.
- `vault_query`'s `contains`/`startsWith` `where` conditions accept an array value (any of up to
  50 needles, validated up front); useful when checking a list field against many candidates
  would otherwise mean one query per candidate. `vault_search`'s `where` shares the same
  compiler, so it gets this too.
- `vault_query` gains a `nonEmpty` op: true when a field is present and not `null`, `""` or
  `[]`. `exists` alone cannot tell an empty list or string from a filled one.
- `vault_links` takes `countOnly`: keeps `total` (the per-kind counts it already reports) and
  returns an empty array for every link list — for a plain "does this note have backlinks"
  check that doesn't need the 9,000-character answer.
- `vault_search` adds a `hint` on zero hits, and only advice that is true for that call: the
  filter matched no note (so no text was searched), the scan stopped at its limit, the regular
  expression matched nothing, or, for a plain search, that it is a literal substring match.
- The in-memory index reconciles itself with the disk. An external job rewrote about 24,000
  files in a minute; the file watcher lost events and the index served stale frontmatter until a
  restart, with no sign of it. `FrontmatterIndex.reconcile()` compares a fresh listing (size and
  mtime: unchanged files are not read) with the index; what differs is re-read, what is new is
  added, and an entry is removed only after its absence is confirmed on disk, because a tool may
  write or move a note while the sweep runs. It runs every `VAULT_RECONCILE_MS` (default
  300000; `0` turns it off, otherwise at least 10000) and when the watcher reports an error. A
  watcher error is never dropped: during a pass it is answered by one more pass, within 30 s of
  the end of the last one by one trailing pass when the gap ends (a watcher that cannot watch reports once
  per folder). A failed pass is logged without its error text (it can carry an absolute path),
  and shutdown waits for the pass in flight. `brainstem_ping` (`index: { notes, builtAt, reconciledAt }`), `/health`
  (`vault.reconciledAt`) and `./brainstem status` show when the index was last checked. An idle
  pass over 37,000 notes takes about a second.
- Every result is bounded as the client receives it, at 48,000 characters (ADR 0007), because on
  a 37,000-note vault they were not: `vault_list` returned 283,000 characters, `vault_links` on
  a hub 161,000, `vault_tags` 146,000, a batch of twenty long notes 91,000. Nothing is estimated:
  each tool weighs its result with the lists empty and its longest hint in place (a path or a
  field name can be a thousand characters) and gives the lists what is left. `vault_list`,
  `vault_links` (its four lists share the room, short lists first), `vault_tags`,
  `vault_search_frontmatter` and `vault_analytics_findings` keep the longest prefix that fits,
  set `truncated`, and say how many of how many are shown and which narrower call to make.
- `vault_search` is bounded like the other list results: its hits travel twice (`files` groups
  what `matches` lists flat), so fifty long lines in long paths outgrew 48,000 characters. It
  keeps the longest run of hits whose two renderings fit together, and sets `truncated`.
- Arguments that are echoed back or compiled are capped where they are declared, so a caller
  cannot make the server answer with 200,000 characters by sending them (a `tag` was echoed
  whole; a 40,000-character `glob` ended in an internal error): a path 1,024 characters, a
  heading path, field name or tag 200, `select` 50 names, a search string or glob 1,000.
- `vault_query` and `vault_recent` bound the whole result, not only the rows: the result stays
  within 48,000 characters, rows (or `values`), `groups`, column names, hints and all (`select`
  takes at most 50 names of 200 characters). Groups get at most half when rows are wanted too (all of
  it with `countOnly`); their example paths are dropped before any group is, and when thousands
  of keys still do not fit the largest groups are kept. A cut is never silent: `truncated` is
  set and a `hint` says what was cut; the row hint counts against the rows asked for (`limit`),
  not against every match, and says so when the groups took part of the room. The number is
  measured: a client with a token limit on tool results took about 51,000 characters and refused
  55,100 and 59,800 (JSON costs more tokens per character than prose); another took 120,000.
- `vault_batch_read` takes `sections` and `maxChars`, as `vault_read` does: the named sections
  of every note in one call. A note that lacks one of the sections still answers and lists it in
  `missingSections`, so a batch over notes of mixed shape never fails. Found by running
  multi-step questions through a fresh model: reading the summaries of a dozen long notes was
  the natural next step, and the only way to do it was one call per note.
- `vault_query` results carry a `hint` when `groupBy` ran over a list field: a note counts once
  under each of its values, so the group counts add up to more than `total`. Two test runs
  out of sixteen took the sum for the total, or suspected a bug.

- `brainstem_guide`: the connection instructions (server conventions plus the owner's
  `_brainstem/instructions.md`) as a tool. Measured on the claude.ai connector: the model
  never sees the MCP `instructions` field, so an owner's vault guide did not reach it at all.
  The descriptions of `vault_list`, `vault_search`, `vault_query` and `vault_read` point to it.
- `vault_read` takes `maxChars` (500–120,000): a look at a note of unknown size without paying
  for 120k characters. `vault_query` takes `countOnly`: `total` and group counts, no rows and
  no example paths (`limit`, `select`, `sort` ignored) — "how many per status" in a few hundred characters instead of thousands.
- `vault_read` takes `sections` (1–10 heading paths): the sections come back in
  document order, joined by a blank line, with `sectionRanges` — one call where a
  reader needed one per heading. Two paths that resolve to the same section return
  it once; an unknown path fails with `NOT_FOUND` and the list of headings, as
  `section` does. `section` and `sections` cannot be combined. Content lines come back
  byte-exact (line endings, trailing spaces); only the blank line between sections is
  synthetic, and a section nested in another requested one is returned once, labelled
  with the heading it resolved to.
- `vault_read` and `vault_daily_note_read` add a second content block with the note's
  `path`, its `hash` and, when the text was cut, how to read the rest. Clients that show
  the model only the content blocks (the claude.ai connector does) never saw the hash —
  so could not pass `expectedHash` — nor that a text was truncated. The first block is
  still the note's text and nothing else. `vault_daily_note_read` also returns `hash` and
  `text` in its structured result, which clients that show only `structuredContent` need
  to see the body at all.
- A truncated `vault_read` or `vault_batch_read` result carries a `hint` that says
  the text is incomplete and how to read the rest (`vault_outline`, then `section` /
  `sections`). The connection instructions now say the same in one line: a
  truncated text is read by section and never written back.
- `vault_append` and the `append` op of `vault_transaction` take `unique`: when the
  target section (or the file, without `heading`) already has a line linking to the
  same `[[target]]` — alias and anchor ignored — or an identical line when the text
  has no wikilink, nothing is written and the result says `skipped: true` instead of
  failing. The transaction `append` op also takes `heading` and `position`, like
  `vault_append` already did, so a note and every reciprocal bullet on the notes it
  links to can be written as one all-or-nothing unit, with retries and parallel
  writers unable to duplicate a bullet.
- `unique` on `vault_append` and the transaction `append` op now also accepts
  `"line"`: skip only when an identical trimmed line already exists, ignoring
  links entirely — for event-log bullets that legitimately link the same note
  more than once (e.g. "away, covered by [[Bob Jones]]" on two different
  dates), which `unique: true`'s same-target rule used to drop.
- `vault_links` takes `filter: { pathPrefix }` (vault-relative, case-sensitive):
  only backlinks, embeds and unlinked mentions whose source path starts with it
  are returned, applied before the result caps, so a note with hundreds of
  backlinks can still be checked one folder at a time. A new `total` object
  reports the outgoing/backlinks/embeds/unlinkedMentions counts after
  filtering and before capping.

### Fixed

- The server promised tool-list change notifications (`tools.listChanged: true`, the SDK's
  default) that a server built per request has no channel to send, and told clients the list
  could be cached for an hour. After a release that added tool arguments, a connector kept
  serving the previous list for more than three hours: readers could not see the new arguments,
  and a call that used one anyway was refused. The capability is now declared `false`, the
  cache hint is five minutes, and the server version changes with every release so a client
  that keys its cache on it sees the change. After an upgrade, reconnect the connector if the
  new arguments do not show up.
- The server went on reporting 0.3.1 through four pull requests that changed its tools: a
  release is a manual step and nothing noticed that it had not been made. The reported version
  now carries the commit the image was built from (`0.4.0+3c421e3` in `brainstem_ping` and
  `/health`), a test fails when package.json, the changelog and the README disagree, CI fails on
  a release tag that does not match package.json, and AGENTS.md says when and how to release.
- The index no longer keeps the text of the whole vault in memory. Every string it stored (a
  link target, a heading, a frontmatter value) was a piece cut out of the note it came from, and
  in V8 such a piece keeps the whole note alive. Measured on a 37,000-note vault: heap after
  indexing 940 MB → 254 MB, process memory 1.29 GB → 0.61 GB, build time unchanged. Index entries
  are now detached copies, and a link no longer stores its own source text (`raw`), only its
  position. A test builds an index over 90 MB of notes in a child process and fails if more than
  20 MiB stays held.
- The index size budget was never connected to anything: no log line, and a vault already over
  it at boot could not have been reported even if it were. It now warns once at boot or on the
  change that crosses it, `./brainstem status` prints a warning (`/health` carries only the
  yes/no, `vault.indexOverBudget`, because it is public), `brainstem_ping` shows `index.bytes`, `index.budgetBytes` and
  `index.overBudget`, and the budget is the measured one (256 MiB of serialized entries, about
  75,000 long notes; the earlier 64 MiB assumed 1–2 KB per note, real notes need 3.5 KB). It is
  a warning line, not a limit: nothing is evicted. The size is counted in bytes (it was UTF-16
  units, which halved it for a vault not written in Latin script), and a budget that is not a
  finite number is refused.
- A note whose frontmatter refers to itself (a YAML alias cycle, `a: &x {b: *x}`) stopped the
  server from starting. Such frontmatter is now refused where frontmatter is parsed, like any
  other invalid block: the note reads as body-only with the reason in `frontmatterError`.
- A query on a field name every object inherits (`constructor`, `toString`) matched every note.
  Only what the frontmatter itself holds is a field, in `vault_query`, `vault_search`'s `where`,
  `vault_search_frontmatter` and the required-frontmatter check. A `__proto__` key in
  frontmatter is kept as an ordinary key, `vault_query` `select` returns it as a column, and
  setting it through `vault_frontmatter_update`, the batch form or a transaction is refused
  instead of reporting success while dropping it.
- YAML aliases could make a 1 MB note cost 116 MB of memory (one anchor used 99 times, written
  out in full by every copy and every result); 45 such notes stopped the server from starting.
  Frontmatter whose written-out size passes what a file may hold (1 MiB) is refused where it is
  parsed; the note reads as body-only with the reason.
- `vault_read`, `vault_daily_note_read` and `vault_frontmatter_update` returned a note's
  frontmatter whatever its size (630,000 characters measured). A block over 24,000 characters
  is left out and flagged (`frontmatterOmitted`, with a `hint` naming the narrower call).
- A YAML `!!set` or `!!omap` value read as `{}` everywhere, and a set that contained itself got
  past the cycle check. A set reads as a list, an ordered map as a mapping; a frontmatter update
  writes them back as such. A tagged timestamp reads as its ISO text and tagged binary as base64.
- `vault_outline` listed a note's frontmatter key names, tags and block ids without a bound (a
  million characters for a note with 9,000 keys). Each list has a budget; `frontmatterKeyCount`
  says how many keys there are, `truncated` and `hint` say what was left out. Headings stay
  whole: they are what an outline is for.
- `vault_read` and `vault_batch_read` say why a frontmatter block could not be used
  (`frontmatterError`: invalid YAML, a cycle, too large) instead of only showing `{}`.
- Tool results may grow without breaking anyone. Output schemas were closed
  (`additionalProperties: false`), and clients cache the tool list: the first result that
  carried a field added after the client's copy was rejected whole with "data must NOT have
  additional properties". Every output schema is now open at every level, and a test walks all of
  them. **Upgrading to this release:** a client that still holds the previous release's tool list
  rejects the results that carry a new field by default: `brainstem_ping` (always), a
  `vault_search` with zero hits, and a `vault_query` grouped by a list field or cut by the
  character budget. It does not see new arguments either. Reconnect the connector after the
  upgrade (that refreshes the list at once); otherwise the list is cacheable for an hour. See
  ADR 0007.
- Tool arguments nobody asked for are now an error instead of being ignored. A misspelled key
  used to be dropped without a word: `vault_frontmatter_update { updates: … }` answered "ok" and
  changed nothing, and `expected_hash` (for `expectedHash`) silently switched the concurrency
  check off for that write. Every tool input is strict, and so are the nested `where`
  conditions, sort keys, tags filters, edit patches, transaction ops, batch items and the
  `vault_links` filter; the error names the unknown key. The one exception is deliberate: a
  canvas node, edge or patch may carry properties the server does not know (JSON Canvas is
  extensible), and they are written through.
- A `vault_search` narrowed by `tags` / `where` / `glob` took its candidates from a presented
  query result. With the new character budget on query rows, a few hundred candidates with long
  paths were cut and matches were lost without a sign. Candidates now come from the complete
  match set (`matchEntries`), which has no presentation limits.
- A condition on a field the note does not have compared against the text "undefined":
  `contains "und"`, `eq "undefined"`, `in ["undefined"]` and a matching `regex` all found every
  note without the field. A missing field now contains nothing, equals nothing and matches no
  pattern (`neq` stays the complement; `exists: false` finds the notes without it), and a null
  field equals `null`, not the text "null". An empty
  `contains` / `startsWith` needle, alone or in a list, is refused: it matched every note, and
  `exists` / `nonEmpty` are the operators for presence.
- `vault_batch_read` resolved `sections` against the body without the frontmatter, so a note
  whose body opens with a horizontal rule lost its headings. It now resolves them against the
  whole note, as `vault_read` does.
- The content block of a truncated `vault_read` carried two truncation markers, the
  second with a wrong total (the already-clamped text was clamped again).
- Frontmatter parsing no longer emits a Node process warning for every note whose
  YAML holds an unquoted `{{placeholder}}` (template notes such as `created: {{date}}`);
  the server log stayed noisy at each index pass.
- A wikilink whose alias (or heading/block anchor) contains a lone `]` — e.g.
  `[[Alice Smith|[Draft] hello]]` — is now recognised, matching Obsidian, which
  resolves it to a link to "Alice Smith". Before, both the link index (so it
  never showed up as a resolved outgoing link or backlink) and `unique` on
  appends stopped parsing at that first `]`, so a `unique` append next to such
  a line could land a duplicate bullet.
- `unique: true` on `vault_append` and the transaction `append` op now
  canonicalises link targets before comparing them, so `[[people/Alice
  Smith]]`, `[[Alice Smith]]`, `[[Alice Smith.md]]` and `[[Alice Smith|Ali]]`
  are recognised as the same target instead of only an exact (lowercased)
  text match. `vault_append` and `vault_transaction` resolve each target
  through the vault graph relative to the note's own path, so two different
  notes that merely share a basename (e.g. `projects/Chart.md` and
  `archive/Chart.md`) are still told apart correctly.
- Wikilinks inside frontmatter values (`author: "[[Alice]]"`, list items) are now
  part of the link index, as they are in Obsidian: they count as backlinks in
  `vault_links`, in `vault_analytics_*` and in the graph, and `vault_move` rewrites
  them. Before, a note whose only link to another was a frontmatter property reported
  zero backlinks, and renaming the target left the property pointing at the old name.

- `vault_read` now includes the note text in `structuredContent` (`text`), not only
  in the content block. MCP clients that render `structuredContent` when it is
  present (Claude Code among them) showed only frontmatter and stats, so a model
  could not see a note's body to make exact-text edits; `vault_batch_read`
  already returned the body. With `section`, `text` is the section slice.
- Invalid YAML frontmatter is refused instead of buried. `vault_frontmatter_update`,
  `vault_batch_frontmatter_update`, the `frontmatter_update` transaction op and
  `vault_write` with `mergeFrontmatter=true` used to treat a note whose leading
  `---` block does not parse as body-only and then *prepended* a fresh block,
  leaving two frontmatter blocks in the file. They now fail with
  `INVALID_INPUT` naming the YAML error, and the file is left untouched.
  `vault_create_from_template` likewise refuses to create a note whose rendered
  frontmatter is not valid YAML (typically a var that was quoted twice), pointing
  at the `unresolved` placeholders. Notes read through `vault_read` still expose
  a broken block as body-only; the new `frontmatterError` field on the adapter's
  `Note` carries the reason.

### Added

- `./brainstem vault show` / `./brainstem vault set <path>` — switch the
  instance to another Obsidian vault without re-running setup. `set` validates
  the folder like `setup` does, rewrites only `VAULT_PATH` in `.env` (the owner
  secret is untouched, unlike `setup --force`), pre-creates `_brainstem/` in
  the new vault, copies `_brainstem/state.json` over from the previous vault so
  already-connected clients keep working, and restarts the containers if they
  were running. In quick-tunnel mode that restart hands out a new public URL,
  as any restart does.

### Changed

- The owner's `_brainstem/instructions.md` may be up to 12,000 characters (was 8,000) before it is cut with a marker: a guide for a large, structured vault (folders, queryable fields, reading recipes) did not fit, and it is read once per conversation through `brainstem_guide`.

- `vault_batch_read` bounds what the client receives, at 48,000 characters (it was 120,000 of
  bodies alone, which a client refused outright: a full batch returned nothing). The result is
  weighed without any body text first: paths, hashes, `missing`, `failed`, `missingSections`,
  hints and frontmatter. Frontmatter gets at most half of the room (on a real vault the
  frontmatter of twenty long notes weighed as much as their bodies); beyond that the largest
  blocks are left out and flagged (`frontmatterOmitted`, with a hint that names `vault_query
  select`). The bodies share exactly what is left, in serialized characters, each cut at the
  longest prefix that fits (a body that opens with line breaks, quotes or control characters is
  denser at the start than on average, so a ratio is not enough); a short note leaves its unused
  share to the long ones. A heading path may be at most 200 characters, and a batch whose paths
  and section names alone would exceed the limit is refused with a clear error (one bad path
  never fails a batch). With `maxChars`, a note costs only what it may return, so capped notes
  strand no room. `sections` is the intended call for long notes.
- Positioning: the README intro, `llms.txt` and the GitHub description/topics
  now say what brainstem is *for* — your Obsidian vault as Claude's second brain
  (personal knowledge management, local-first, persistent memory) — before
  saying how it runs, and state plainly what it is not (no RAG/embeddings, no
  Obsidian plugin, no schema of its own, no methodology, single-user).
  `llms.txt` gains the user guide, the vault-graph spec and ADR 0006. No
  behaviour change.

### Added

- `vault_query` takes `sum` (1–10 field names): exact totals over *every* match, not only the
  rows a result can carry, in a new `sums` (and `sumCounted`, so a reader can tell "0" from "no
  data" — only finite numbers count, not a numeric string or a boolean). With `groupBy`, each
  group also gets its own `sums`/`sumCounted`, over just its own matches. Sixteen fresh models
  answering real multi-step questions kept adding up a partial `rows` array by hand and getting
  it wrong; the truncation hint now names `sum` (and `countOnly` + `groupBy` for counts) as the
  way to get an exact number instead.
- `vault_query` takes `groupPrefix`: with `groupBy`, keep only group keys that start with it
  (e.g. `groupBy: "tags", groupPrefix: "topic/"`). Refused without `groupBy`.
- `vault_query` adds a `hint` when a `pathPrefix` matches nothing because no note exists under it
  at all (as against notes existing there but none matching `where`/`tags`), so a reader is not
  left to double-check with a separate listing.
- `vault_list` gains `folders` (`{ path, files }`: every note and attachment under each listed folder, at any depth, counted from the index whatever depth or glob was asked)
  and orders `entries` shallowest first — but only when the listing would otherwise be truncated.
  A deep listing used to return the first ~2,000 paths in on-disk order, i.e. the contents of
  whichever big folder came first alphabetically, and the reader learned nothing about the shape
  of the rest; eight of sixteen fresh models paid 25,000–48,000 characters for exactly that. An
  untruncated listing is unchanged: no `folders`, same order as before. One more case takes
  the same form: a listing deeper than one level, without a glob, that holds more than 200
  entries. It fits the budget (45,000 characters for a folder of 600 pages) and is still not
  an answer to "what is in here"; a glob asks for the paths themselves.
- `vault_batch_read` says how many missing paths had a suggestion that did not fit
  (`suggestionsOmitted`); a `sum` that overflows only inside a group is named in the hint, and
  an intermediate overflow no longer hides a finite total (the total is plain addition unless
  that overflowed). The shape form applies only where the listing holds sub-folders.
- `vault_batch_read` takes `frontmatter: false`: every note's `frontmatter` comes back `{}`
  (`frontmatterOmitted: true`) and the room it would have used goes to bodies instead — readers
  who only needed note text were losing several bodies per batch to long frontmatter blocks
  (a list of ids, most often).
- `vault_read`'s `NOT_FOUND` gains up to 3 `Did you mean: "…"?` suggestions, and
  `vault_batch_read` gains a `suggestions` entry per missing path that has one, when a requested
  path's folded form (Unicode NFKC; typographic quotes/apostrophes, en/em dashes and the
  non-breaking hyphen to their ASCII equivalents; repeated/non-breaking spaces to one; lower-
  cased) matches an indexed path exactly, or has the same folded file name in another folder. Cheap and
  predictable — no fuzzy distance matching — because it runs on every miss. A reader who typed a
  straight apostrophe where the file name has a typographic one used to be told only "does not
  exist".

### Fixed

- `vault_query`'s `eq`/`in` (and `vault_search_frontmatter`'s `equals`) are now link-aware: a
  frontmatter value written as a wikilink (`"[[Alpha Person]]"`, `"[[people/Alpha Person]]"`,
  with an alias or a heading) is found by the plain name (`"Alpha Person"`) and by the full
  target (`"people/Alpha Person"`), for a scalar field and for a list element. A reader who asked
  for `owner in ["Alpha Person"]` used to get zero rows and no explanation because the field held
  `"[[Alpha Person]]"`. `contains`/`startsWith` are unchanged (still plain substring/prefix).

## [0.3.1] — 2026-08-31

### Added

- `docs/user-guide.md` — a guide for non-technical users (managers, marketing):
  what the connector is for, how to connect from Claude, copy-paste prompts,
  the safety net, and honest limits (Claude-only, single-user). Linked from
  the README intro.

### Changed

- Ordering ties in `vault_tags`, `orphan_notes` and `hubs` now break
  case-insensitively everywhere (previously tags did, orphans/hubs did not);
  the tag list also stops rescanning every tag per call, so `vault_tags` on
  tag-heavy vaults is noticeably cheaper.
- Write-type tools (`vault_write`, `vault_append`, `vault_edit`,
  `vault_frontmatter_update`, canvas writes, templates, daily notes, link
  rewrites during `vault_move`) index the content they just wrote instead of
  re-reading it from disk — same results, fewer reads per mutation. A freshly
  written attachment or newly created canvas is also resolvable by `[[name]]`
  immediately, without waiting for the filesystem watcher.
- The `regex` operator's subject cap (2048) in `vault_query`/`vault_search`
  `where` conditions now counts characters (code points), not UTF-16 units —
  emoji-heavy values up to 2048 characters match instead of being rejected at
  half that length.

### Fixed

- `vault_create_from_template` reports `{{…}}` placeholders whose name the
  grammar cannot parse (space- or digit-led, e.g. `{{my var}}`, `{{2nd}}`) in
  `unresolved` instead of silently passing them through.
- "No heading … found" messages list an identical sibling heading path once
  instead of repeating it.
- Size-limit errors for sub-MiB limits no longer print a rounded "(0.0 MiB)".

## [0.3.0] — 2026-08-31

### Added

- Vault graph tools: `vault_links` (outgoing links, backlinks, embeds, unlinked
  mentions), `vault_tags` (tag list with counts, or the notes carrying one,
  nested-tag aware), `vault_outline` (headings, block ids, word/link/backlink
  counts). `vault_analytics_summary` gains `orphan_notes`, `ambiguous_links`
  and a `hubs` block; `broken_wikilinks` now comes from the graph.
- Safe concurrent writes: `expectedHash` on `vault_write`, `vault_edit`,
  `vault_append`, `vault_frontmatter_update`, `vault_batch_frontmatter_update`
  and single-file `vault_move`/`vault_delete` — a stale hash fails with a new
  `CONFLICT` error carrying the current hash instead of overwriting silently.
  All mutating calls for a path are serialized through a keyed write lock.
- `vault_transaction` — up to 20 `write`/`edit`/`append`/`frontmatter_update`/
  `move`/`delete` ops applied as one unit, with a pre-flight check, a journal
  under `_brainstem/tx/` for rollback, and `dryRun` support.
- `vault_query` — Bases-style structured queries (`where`, `tags`,
  `pathPrefix`, `select`, `sort`, `groupBy`, `limit`) over the in-memory index,
  no disk reads. `vault_recent` — notes by modification time.
- Search upgrade: `vault_search` gains `regex` (ripgrep-only), `tags`, `where`
  and `glob` filters, and now returns matches grouped per file.
- Section-level read/append: `vault_read { section }` returns one heading's
  text; `vault_append { heading, position }` writes inside a section instead
  of always at the end of the file.
- Canvas completion: `vault_canvas_update_node` and `vault_canvas_remove`;
  canvas writes accept `expectedHash`.
- `.base` files join the text file types (read/write/search/list as
  YAML — no query evaluation); the binary attachment allowlist now covers
  Obsidian's full accepted set (avif/bmp/svg images; mp3/m4a/ogg/wav/flac/webm/
  3gp audio; mp4/mov/mkv/ogv/webm video), with a new `MAX_BINARY_BYTES` env
  var (default 8 MiB) capping attachments separately from text writes.
- `vault_create_from_template` — renders `{{title}}`/`{{date}}`/`{{time}}`/
  `{{var}}` placeholders (plus `{{date:FMT}}`/`{{time:FMT}}`) into a new note,
  with `uniquePrefix` for Obsidian's Unique Note filename style.
- 30 vault tools total (up from 21). `DEFAULT_INSTRUCTIONS` rewritten for the
  larger surface: find via search/query/tags/links, read an outline and a
  section, edit with `expectedHash`, batch multi-note changes through
  `vault_transaction`.

### Changed

- `vault_move` now rewrites wikilinks, Markdown links and canvas file nodes
  that point at the moved note or folder by default (`updateLinks: false`
  restores the old behaviour); a conflict on one linking note is reported in
  `failed[]` without aborting the others.
- Write tools (`vault_write`, `vault_edit`, `vault_append`,
  `vault_frontmatter_update`) and reads (`vault_read`, `vault_batch_read`,
  `vault_outline`) return a `hash` so a subsequent edit can pass
  `expectedHash` at no extra cost.
- `vault_search` output adds `files[]` (matches grouped per file, preferred);
  the flat `matches[]` array is kept for compatibility.
- The `regex` operator in `vault_query`/`vault_search` `where` conditions now
  runs on a built-in linear-time matcher over a reduced syntax (literals, `.`,
  `[classes]`, `* + ? {m,n}`, `|`, `(...)`) instead of a JavaScript `RegExp`:
  patterns are a FULL match against the value (`^`/`$`, backreferences,
  lookarounds and named groups are rejected with `INVALID_INPUT`). Matching is
  linear in the value's length with hard caps on pattern size and complexity —
  the catastrophic-backtracking class that could previously hang the server
  now completes in milliseconds; a worst-case crafted pattern costs seconds
  over a large vault, never unbounded time. Regex `vault_search` over file *contents* still
  goes through ripgrep and is unchanged.
- Every error result now carries `structuredContent` with its `code` (and any
  details, e.g. a `CONFLICT`'s `currentHash`), not just `CONFLICT`.

## [0.2.0] — 2026-08-30

### Added

- Owner-editable instructions for Claude: `<vault>/_brainstem/instructions.md`
  (seeded at first start) is sent as the MCP server's `instructions` on every
  connection, on top of a fuller built-in guide to the vault tools.
- Prebuilt images on GHCR (`ghcr.io/vaneavasco/brainstem-mcp`,
  `…/brainstem-mcp-tunnel`; amd64 + arm64) for every commit on `main` and every
  release tag. `./brainstem up` pulls the image for the checked-out commit and
  only builds locally when nothing matches (`--build` forces a build,
  `--no-build` refuses one).
- `AGENTS.md` (+ `CLAUDE.md` importing it) for coding agents working on the
  repo, and `llms.txt` pointing LLMs at the right documents.

### Changed

- `./brainstem up` / `start` default to pulling the prebuilt image instead of
  building. `--no-build` keeps its meaning (never build) but now tries the
  registry first and only then reuses the last local build; new `--build`
  forces a local build.
- `./brainstem update` restarts with a plain `up`, so it runs the prebuilt image
  of the commit it just pulled instead of forcing a local rebuild.

## [0.1.0] — 2026-08-30

First public release. Beta: verified end-to-end on Linux with Claude Code and
claude.ai web; see *Status* in `README.md` for what is not yet verified.

### Added

- 21 vault tools over a local Obsidian vault (list, search with ripgrep, read,
  write, append, move, soft-delete to `.trash/`, frontmatter update, daily
  notes, canvas, analyze …), served over MCP Streamable HTTP with the
  official TypeScript SDK 2.0.
- Single-user OAuth 2.1 authorization server: Client ID Metadata Documents
  (host allowlist, SSRF-hardened fetch), PKCE, consent page gated by an
  owner secret with lockout, refresh-token rotation with family revocation,
  `/oauth/revoke`, Protected Resource Metadata, rate limiting.
- All server state as hashed JSON in the vault's reserved `_brainstem/`
  folder, so a synced vault carries the state to another machine.
- Cloudflare tunnel in two modes: `cloudflare` (named tunnel, stable URL,
  `TUNNEL_TOKEN`) and `quick` (trycloudflare.com URL, rotates on restart,
  written to `_brainstem/connection.md`); `none` for Claude Code only.
- Cross-platform launcher (`./brainstem`, `brainstem.cmd`) and TypeScript CLI:
  `start`, `setup`, `up`, `down`, `status`, `url`, `logs`, `secret`, `update`,
  `doctor`, `revoke-all`.
- Docker Compose deployment (app + tunnel), CI with unit/integration suites
  and a Docker smoke test, `npm run mcp:call` headless client for developers.

[0.10.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/vaneavasco/brainstem-mcp/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/vaneavasco/brainstem-mcp/releases/tag/v0.1.0
