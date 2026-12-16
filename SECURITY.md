# Security policy

brainstem-mcp is an OAuth 2.1 authorization server plus an MCP server that
exposes your Obsidian vault to Claude over a public tunnel. Security reports
are welcome and taken seriously.

## Reporting a vulnerability

Please **do not open a public issue** for anything that could be exploited.

- Preferred: GitHub → *Security* tab → **Report a vulnerability** (private
  vulnerability reporting).
- Fallback: e-mail the maintainer at the address on the commits
  (`git log -1 --format=%ae`).

Include what you found, how to reproduce it, and the commit or tag you tested.
You should hear back within a week. Fixes ship as a new tag and a note in
`CHANGELOG.md`; you will be credited unless you prefer not to be.

## Supported versions

Only the latest tag on `main` is supported. `./brainstem update` moves you to
it.

## Scope

In scope: anything reachable through the public URL — `/mcp`, the `/oauth/*`
endpoints and consent page, the metadata documents, `/health` — and the CLI's
handling of `.env` and `_brainstem/state.json`.

The app's port is published on the loopback interface (`127.0.0.1`) by default
(`BIND_ADDRESS` in `.env`); only the tunnel, over the Compose network, and local
processes reach it. `BIND_ADDRESS=0.0.0.0` opts into every interface and is the
owner's decision. The HTTP server also bounds the time to receive a request
(5 minutes).

Out of scope: vulnerabilities in Docker, cloudflared, Node.js or Claude itself
(report those upstream), and attacks that require the owner secret or the
host machine.

## Bundled ripgrep

The Claude Desktop bundle contains a third-party executable: ripgrep 16.0.0
(`vendor/ripgrep/<platform>-<arch>/rg`, four platforms), used by `vault_search`.
It is the unmodified official release asset from the `BurntSushi/ripgrep`
GitHub releases (MIT or Unlicense; the licence files and a `NOTICE.md` travel
in the bundle). The SHA-256 of each archive is pinned in
`scripts/ripgrep-vendor.ts` and checked before anything is unpacked; the build
fails if it differs. The binary runs as the user who runs Claude Desktop, with
the vault folder as its working directory and only the vault folder as its
search path, and is always started by absolute path and with `--no-config`, so a ripgrep
config file of the user cannot widen the search or change its regex engine. A ripgrep release that fixes
a security issue means a new brainstem-mcp release: the bundled copy does not
update itself. The binaries statically include PCRE2; the server never enables it
(it does not pass `-P`).

A source checkout gets the same binary at run time: when `./brainstem stdio`
finds no ripgrep, it downloads this machine's pinned archive into
`vendor/ripgrep/` through the same code (`vendorRipgrep`), so the same SHA-256
check runs before anything is unpacked; a download that finishes after its 10 s
deadline is refused before that check and writes nothing. `BRAINSTEM_NO_RIPGREP_FETCH=1`
switches it off.

## The index cache

Both servers keep a cache of the frontmatter index outside the vault
(`src/storage/local-cache.ts`; README → *The index cache*). It holds, for every
note, its path, size, modification time, hash, frontmatter, tags, links,
headings, block ids and word count: not the body text, but much of what the
notes say about themselves. It is a hint, never a source: an entry is used only
when the note's size and time in the current listing match it exactly.

Under Docker it lives in the named volume `brainstem-cache` (`compose.yaml`,
mounted at `/cache` in the app container), not next to the vault, so a vault
sync never carries it. On the host the volume's files are under Docker's own
data folder (`/var/lib/docker/volumes/<project>_brainstem-cache/` on Linux),
readable by root; anyone who can run `docker` on that host (the `docker` group)
can mount the volume and read it too. Inside it, the server creates its folder
`0700` and the cache file `0600`, owned by the user the app runs as
(`HOST_UID`). `/cache` itself is `1777` in the image so that any `HOST_UID` can
create its folder there.

`./brainstem down` does not remove the volume (it runs `docker compose down`
without `-v`), so the cache survives a stop, an update and a restart. To remove
it: `docker compose --profile tunnel down -v` from the brainstem folder, or,
after `./brainstem down`, `docker volume rm <project>_brainstem-cache`
(`docker volume ls` shows the name). To keep no cache at all, set `BRAINSTEM_INDEX_CACHE=off` in `.env` and
restart; the server then reads every note at each start, and the volume can be
removed as above.

A stop saves the cache when the index changed. The HTTP server gives that save
2 s, after up to 7 s spent letting open requests finish, all inside its own 10 s
hard exit and Docker's 10 s stop grace; a save that does not finish in its 2 s is
dropped. A save is written to a temporary file and renamed over the cache only
when complete, so a dropped save, or one cut short (a killed container, a full
disk), leaves the previous cache file as it was; the next start then reads more
notes from disk.
The warning logged when the cache cannot be used, and a failed save, name a
file-system error code, never a path.

## Authorization and refresh grants

Every grant is checked and written in one step of the token store (one queue for every read and
every write), so two requests at the same moment cannot each see a state the other is changing.

A code is single-use and lives 60 seconds. If a code that was already exchanged is presented again
with the right client, redirect URI, PKCE verifier and resource, the server revokes every token of
the first exchange (also when the two requests arrive at the same moment) and answers
`invalid_grant`. The log warning carries the token family id and the count, never a code or a
token. A second request without the right verifier, client, redirect URI or resource gets
`invalid_grant` and ends nothing, so someone who only saw the code cannot close the owner's
session. A refresh token that is rejected, or used again after its 60-second retry window, revokes
its whole family.

Limits:

- `./brainstem revoke-all` writes the state file from another process. The running app notices the
  change at its next step, but a write that lands between that step's reload and its rename can be
  overwritten. For certainty stop the app, run it, then start the app.
- For 60 seconds after a rotation the same refresh token is still accepted (network retries). A
  thief who uses it in that window gets a chain of their own. It stays valid until a token of the
  family is revoked (for example an old refresh token replayed after the window, `/oauth/revoke`,
  or `./brainstem revoke-all`); nothing revokes it on its own.
- Since 0.10.0 the check of a bearer token (`getToken`, on every `/mcp` request) goes through the
  same queue as the store's writes, so it waits for the writes queued before it, and it first
  looks at the state file's stamp (`fs.stat`). A write or a stat that hangs (a vault on a
  network share that stopped answering, a scanner holding the file) holds every `/mcp` request
  until it ends. Before 0.10.0 a check was answered from memory, which let a read put an older
  document over a newer one.
- Whoever holds an access token can end that client's session (presented as `refresh_token`, or at
  `/oauth/revoke`).
- A first presentation of a code with a wrong verifier spends the code; the client asks again.
- A client that sends its own token request for a code a second time (a retry after an answer
  that was lost on the way) makes a complete, valid second presentation: the server cannot tell
  it from a stolen code, revokes the tokens of the first exchange, and the owner approves the
  client again. The log line `oauth authorization code reused; family revoked` shows it happened.
- A code presented again after its 60 seconds are over is simply unknown: it revokes nothing.
- A sync client that restores an older state file restores what that file held: tokens revoked
  since then are valid again.

## Design notes for reviewers

`README.md` → *Security model* summarises the guarantees; the binding design is
`docs/superpowers/specs/2026-08-28-single-user-local-tunnel-design.md`, and the
adversarial reviews that shaped the implementation are in `docs/reviews/`.

The reserved folder `_brainstem/` and hidden (dot) folders are protected so that no spelling of a
path and no link reaches them, within the limits listed under "Not covered" below. The name rule (`isReservedName`, `src/storage/path-policy.ts`)
covers another letter case or Unicode form of the name. `assertInsideRoot`
(`src/storage/local-fs.ts`), which every path operation passes (named search paths and
`vault_transaction` included), resolves where the path really leads, the whole path and not only
the part that exists yet, so a Windows short name (`_BRAIN~1`) or a link inside the vault that
points there is refused; a link that leads to the vault root itself is refused as a path. The
reserved folder is also recognised by identity (same device and file number), for disks that do not
report real names; this was confirmed on an NTFS disk mounted on Linux (Docker Desktop on Windows
itself was not run). A name that opens an entry but is not in its folder's listing (a Windows short
name, the `NAME~1` shape) is refused, for folders and files, on any disk, whether it is typed or is
the target of a link. The rule was run on a real NTFS disk mounted on Linux during the review
(typed names and link targets); the Windows cases are in the CI suite. Listing, search, the index and the file
watcher do not walk into links; a link named as the base folder or inside a named path is followed
only when it leads to an ordinary place inside the vault (the watcher and
the index's own events do not pass `assertInsideRoot`: the watcher, `src/storage/folder-watch*.ts`,
only lists folders and `lstat`s entries and never opens a file; it does not walk into an entry that
is a link, and each time it has read a folder, the vault root included (a listing, or `lstat`s of
names in it), it `lstat`s the folder itself again and uses what it read only if the folder is still
a real directory, so a listing made through a link is thrown away (except within a double swap,
below); a vault root that is not one (a link or a file at the vault path) is kept and retried,
never dropped, and never followed once a look at the vault path shows it: the first look that
shows the vault path is not a real directory marks it lost, and nothing below it is read until a
look shows a directory there again (before any look at the vault path has shown the link, a
listing of a folder below it can still go through the link as an ancestor: the replaced-ancestor
limit below); it takes new names only from a folder's listing and skips dot names and the
reserved name; the index asks the adapter before it adds anything).

Not covered:

- A short name set by hand that does not have the usual `NAME~1` shape (this needs prior access
  to the disk).
- A refused short name tells the caller that an entry with that name exists (`INVALID_PATH`
  rather than `NOT_FOUND`).
- A real name of the `NAME~1` shape inside a folder that can be entered but not listed is refused.
- Hard links to a file inside `_brainstem/` or inside a hidden folder.
- The window between the check and the write.
- A folder replaced by a link while the server runs is noticed at the next listing of that folder
  (or of the replaced ancestor); until then the watcher can report paths below it. The adapter's
  own path check still refuses to read through a link that leads outside the vault or into
  `_brainstem/`.
- A folder (the vault folder included), or an ancestor, swapped away and back within one listing
  and its confirmation (two swaps in milliseconds): the watcher's check sees the original folder
  again and uses the listing. When the folder in between is a real directory inside the vault,
  that is only a correctness limit (wrong creates, updates and deletes until the folder's next
  listing or the timed reconcile). When it is a link, it is also a visibility limit, to names
  and stamps: the names behind the link are taken for that one listing as entries of the folder
  and reported as create, update and delete events (and their sizes and times can be read, which
  are only compared); no content is read. Once the folder is back, a path built from those names
  leads either to nothing or to the folder's own entry of that name, so the index, which reads
  each through the adapter, finds nothing from behind the link (and the adapter refuses a link
  out of the vault if one is there again when it reads); nothing from behind the link reaches a
  tool result, a log line or the index cache.

Limits on notes another program writes at the same time:

- The tools whose read is separate from their write (`vault_move`'s link rewrites, `vault_append`
  at a heading, and the canvas tools that change an existing canvas) write with the hash of what
  they read, so an edit another program made in between is answered with `CONFLICT`, not
  overwritten.
- The adapter's own read-modify-write operations (`vault_edit`, `vault_append` without a heading
  and `vault_daily_note_append`'s append, `vault_frontmatter_update`,
  `vault_batch_frontmatter_update`, and `vault_write` with `mergeFrontmatter`) read and write
  within one call; a caller's `expectedHash`, when given, is checked inside that call.
  `vault_append` with `unique` decides whether the line is already there on a read of its own,
  made before that call: a line another program adds in between is not lost, but the same line
  can then be in the note twice.
- For all of them, what remains is the window between the check (or the read) and the write,
  listed under "Not covered" above: an edit another program makes in it is overwritten.
- `vault_transaction` does not check at write time yet: an edit made between its checks and its
  writes is overwritten. When a transaction fails part of the way, its rollback puts back the
  copy it saved of every existing note the transaction was to change, also of those its failed
  run had not yet reached: an edit another program made to one of them after the transaction's
  checks is overwritten by the rollback too.
- A tool that creates a note which must not exist yet (the daily note from its template, a
  canvas's first node, `vault_create_from_template`, `vault_append` on a file that does not exist
  yet) checks and then writes, so another program creating that same file in that instant is
  overwritten. A move (`vault_move`, or a `move` step of `vault_transaction`) likewise checks that
  nothing is at its destination and then renames: a file another program creates there in that
  instant is replaced by a moved file; a moved folder fails on it instead, unless what was created
  there is an empty folder, which the rename replaces on Linux and macOS.

Not run, which is a statement about testing and not a known hole: the HTTP server in Docker
Desktop on Windows and on macOS.
