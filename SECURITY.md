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

## Design notes for reviewers

`README.md` → *Security model* summarises the guarantees; the binding design is
`docs/superpowers/specs/2026-08-28-single-user-local-tunnel-design.md`, and the
adversarial reviews that shaped the implementation are in `docs/reviews/`.

The reserved folder `_brainstem/` and hidden (dot) folders are protected two ways, so that no
spelling of a path and no link reaches them: the name rule (`isReservedName`,
`src/storage/path-policy.ts`) covers another letter case or Unicode form of the name, and
`assertInsideRoot` (`src/storage/local-fs.ts`), which every path operation passes (named search
paths and `vault_transaction` included), resolves where the path really leads, so a Windows short
name (`_BRAIN~1`) or a link inside the vault that points there is refused. Not covered: a hidden
file reached by its own Windows short name (the last path component is not resolved, on purpose:
resolving it opens the file); hard links to a file inside `_brainstem/`; a Linux process working
over a shared Windows or macOS disk, where the system does not report the real name, so only the
name rule applies; and the window between the check and the write.
