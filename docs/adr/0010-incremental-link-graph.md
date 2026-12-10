# ADR 0010 — The link graph updates incrementally

Date: 2026-12-10 · Status: accepted

## Context

`VaultGraph` rebuilt every derived structure (name maps, every note's resolved links, backlinks, tags) whenever `index.version` changed, and every index mutation bumps the version. Writes and `vault_transaction` call `graph.resolve`, so on a 40,000-note vault each write paid a full rebuild, and a folder move paid one per moved note (over a minute for about 100 notes).

## Decision

1. The index tells its subscribers what each version bump touched: `subscribe(listener)` receives an `IndexChange` (`notes`, `assets`) synchronously, once per bump, after the index's own state is consistent. `hasAsset` is a membership test without copying the set. Stored `IndexEntry` objects are never mutated, so an old entry can be compared with the current one.
2. `VaultGraph` (default `incremental: true`) subscribes in its constructor and collects the changed paths. `ensureFresh()` rebuilds in full when never built, when more than `MAX_INCREMENTAL_CHANGES` paths are pending, or when the number of notifications differs from the version distance (a missed notification); otherwise it applies the pending changes. `incremental: false` subscribes to nothing and rebuilds on every version change: it is the reference the randomized oracle test (`tests/vault/graph-incremental.test.ts`) compares the incremental graph with, after every operation.
3. A link target is turned into what resolving reads (self, by path or by base name, note key, asset key) by one helper (`src/vault/graph-lookup.ts`), used by `resolveCore` and by the per-source dependency record, so a link depends on exactly what resolving it reads. A path-set change (a note or asset added or removed) dirties every source whose record holds one of the change's tokens. A changed or removed note whose headings or block ids differ dirties the sources with anchored links to it.
4. Names that differ only in letter case share a key: the graph keeps their members, so the lookup returns what a full rebuild returns (the last note in code-unit order; the last asset in the index's own set order).
5. Backlinks are stored per target and per source, so dropping one source's contributions never scans a target's list; the ordered list is built on demand. Order is part of the contract: by source path in code-unit order, then link position (as a full rebuild gives).
6. Tag structures are rebuilt in full, lazily, when a note was added or removed or a changed note's tags differ.
7. `refresh()` forces a full rebuild. The move planner calls it before reading `graph.backlinks`, so link rewriting always starts from a full rebuild: a stale backlink there would leave a link pointing at nothing, and one rebuild per move is the price. The folder move computes the bare-name uniqueness of every new path once before its rewrite loop.

## Consequences

- A write costs the changed notes plus the sources depending on them; a path-set change scans every source's dependency record, which is linear in the number of sources (a reverse token index is the next step if that shows in measurements).
- Backlinks, unresolved and ambiguous lists come back in a stable order.
- The graph adds a per-note `seen` entry, a token record and a per-target source map; the 8,000 bytes per note bound of the scale test still holds.
- Rollback is the previous release.
