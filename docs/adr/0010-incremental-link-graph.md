# ADR 0010 — The link graph updates incrementally

Date: 2026-12-10 · Status: accepted

## Context

`VaultGraph` rebuilt every derived structure (name maps, every note's resolved links, backlinks, tags) whenever `index.version` changed, and every index mutation bumps the version. Writes and `vault_transaction` call `graph.resolve`, so on a 40,000-note vault each write paid a full rebuild, and a folder move paid one per moved note (over a minute for about 100 notes).

## Decision

1. The index tells its subscribers what each version bump touched: `subscribe(listener)` receives an `IndexChange` (`notes`, `assets`) synchronously, once per bump, after the index's own state is consistent. `hasAsset` is a membership test without copying the set. Stored `IndexEntry` objects are never mutated, so an old entry can be compared with the current one.
2. `VaultGraph` (default `incremental: true`) creates `IncrementalLinks` (`src/vault/graph-incremental.ts`), which subscribes to the index in its constructor and collects the changed paths. `VaultGraph.ensureFresh()` rebuilds in full when never built, when more than `MAX_INCREMENTAL_CHANGES` paths are pending, or when the number of notifications differs from the version distance (a missed notification); otherwise it applies the pending changes. `incremental: false` uses `ReferenceLinks` (`src/vault/graph-reference.ts`) instead, which subscribes to nothing and rebuilds on every version change: it is the reference the randomized oracle test (`tests/vault/graph-incremental.test.ts`) compares the incremental graph with, after every operation.
3. A link target is turned into what resolving reads (self, by path or by base name, note key, asset key) by one helper (`src/vault/graph-lookup.ts`), used by the resolution rule (`NameTables.resolve`, `src/vault/graph-names.ts`) and by the per-source dependency record, so a link depends on exactly what resolving it reads. A path-set change (a note or asset added or removed) dirties every source whose record holds one of the change's tokens. A changed or removed note whose headings or block ids differ dirties the sources with anchored links to it.
4. Names that differ only in letter case share a key: the graph keeps their members, so the lookup returns what a full rebuild returns (the last note in code-unit order; the last asset in the index's own set order).
5. Backlinks are stored per target and per source, so dropping one source's contributions never scans a target's list; the ordered list is built on demand. Order is part of the contract: by source path in code-unit order, then link position (as a full rebuild gives).
6. Tag structures are rebuilt in full, lazily, when a note was added or removed or a changed note's tags differ.
7. `refresh()` forces a full rebuild. The move planner no longer calls it (changed in 0.10.0, after the oracle tests, a 1.9-million-comparison review probe and an end-to-end probe all found the incremental graph equal to a rebuild; the rebuild cost about 0.9 s at 40,000 notes, under the write lock, on every move). What guards a move now, and against what:
   - Against a note changed during the move (the checks in `replanInLock` and `applyLinkRewrites` in `src/tools/move.ts`; earlier reviews numbered them F1 to F3, but no marker in the code carries those names): the plan that is applied is made under the write lock in one synchronous step (`replanInLock`); a backlink is used only if its `LinkRef` is one of the objects of its source's current index entry, and the plan records that entry's hash; only text with that hash is spliced, and the write carries it as `expectedHash`.
   - Against spans that overlap or repeat (a Markdown link inside a wikilink's alias, a backlink listed twice): `rewriteLinks` splices nothing in that note, and the note is reported.
   - Against a disagreement between the backlink tables and the name tables (a current `LinkRef` listed under the wrong target, as a dependency-tracking error would leave it): every backlink is resolved again through the name tables and used only if it gives the moved path; otherwise the note is refused, reported in `failed[]`, and one path-free warning is logged.
   - Against an error in the name tables themselves: only the oracle tests, the planner's own included (`tests/vault/graph-incremental.test.ts`: the complete plan from the incremental graph, after random churn with no query, equals the plan after `refresh()`, and the scan added nothing: no warning, no extra rebuild).
   - Against a backlink the graph misses: under the same lock, one pass over the index's own entries and their `links` (`scanBacklinks`). A link whose target's last segment could name a moved file (a filter that is a superset of what resolution accepts: letter case, with or without `.md`, an asset's full name) is resolved through the name tables, and every one that resolves to a moved path must be among the links the graph listed. If one is not, the graph is rebuilt (`refresh()`) and the plan made again, once, in the same synchronous step, with one path-free warning. If the rebuilt graph still does not list it, that note is not rewritten and is reported in `failed[]` (its links to the moved note were not updated, with the new path), with a second warning. The scan costs an ordinary note's move about 40 ms at 40,000 notes.
   - Still not guarded: an error in the name tables themselves (the scan resolves through them, so it cannot see it); a link that the note's own index entry does not hold (the scan reads the same entries); and a source the graph missed at the first plan too, which is outside the lock set and so is reported rather than rewritten.

   The folder move computes the bare-name uniqueness of every new path once before its rewrite loop.

## Code layout

Each module's opening comment says what it owns and what it must never do.

- `src/vault/graph.ts` — `VaultGraph`: the public queries, the freshness decision (`ensureFresh`: nothing, an incremental update or a full rebuild) and the `stats()` counters. It builds no table itself; it calls the `LinkTables` interface and the tag tables. Every name callers import from the graph is still exported here.
- `src/vault/graph-types.ts` — the shared shapes (`Resolution`, `ResolvedLink`, `Backlink`) and the `LinkTables` interface. Types only.
- `src/vault/graph-lookup.ts` — what resolving a link target reads (`lookupOf`) and the tokens that depend on it (`tokensOf`, `noteTokens`, `assetTokens`).
- `src/vault/graph-names.ts` — `NameTables`: the four name maps and the resolution rule, the one piece of logic both modes run.
- `src/vault/graph-reference.ts` — `ReferenceLinks` (`incremental: false`): resolves every note from scratch on each rebuild and owns the authoritative backlink lists. No incremental code: it is the oracle.
- `src/vault/graph-incremental.ts` — `IncrementalLinks` (the default): the subscription, pending paths and notification count, the per-note `seen` entries, dependency records and the intern table, backlinks by target and source (with a lazily built ordered list per target, a cache only), the members of keys several paths share, and `applyPending` with its helpers. `MAX_INCREMENTAL_CHANGES`, `INTERN_SLACK` and `INTERN_FLOOR` live here.
- `src/vault/graph-tags.ts` — `TagTables`: always rebuilt in full, on a full graph rebuild or lazily after the incremental mode marks them stale.

## Consequences

- A write costs the changed notes plus the sources depending on them; a path-set change scans every source's dependency record, which is linear in the number of sources (a reverse token index is the next step if that shows in measurements).
- Backlinks, unresolved and ambiguous lists come back in a stable order.
- The graph adds a per-note `seen` entry, a token record and a per-target source map; the 8,000 bytes per note bound of the scale test still holds (6.7 KB per note measured, the base-name lists being sized to fit).
- Between two queries `seen` keeps the old entry of each note replaced since the last update: at most `MAX_INCREMENTAL_CHANGES` (2,000) of them, since one more pending path is an overflow, which releases every incremental table at once (the next query rebuilds them anyway). The scale test replaces every entry without a query and asserts the heap does not grow.
- Rollback is the previous release.
