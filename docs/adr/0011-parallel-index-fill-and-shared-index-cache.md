# ADR 0011 — A cold index fill parses on worker threads, and the HTTP server shares the index cache

Date: 2026-12-15 · Status: accepted

## Context

Both servers build the frontmatter index by listing the vault and reading and parsing every note (YAML, links, headings, block ids). In 0.10.0, on the scale test's 40,000-note vault and one development machine, that build took 19.6 to 21.0 s, on one thread. The stdio server had a machine-local cache of the index (ADR 0008) and started from it in 2.7 to 2.8 s; the HTTP server had none, so it did not listen for the whole build at every restart and every `./brainstem update`.

Two changes of this release attack that time from both ends. Concurrent reads and stats (a batch read starts all its reads; a folder's files are statted 32 at a time) bring the build on one thread to 11.4 to 11.7 s; the parsing that remains is CPU work, which one thread cannot do faster. And a restart that has a cache does not need a build at all.

## Decision

### 1. The CPU work of a cold fill runs on a small pool of worker threads

- **When.** `FrontmatterIndex.fill` starts a pool only when it has a plan (`size` 1 or more), at least `minNotes` notes to read after the cache's hits (`INDEX_POOL_MIN_NOTES`, 2,000: below that, starting threads costs more than it saves), and an adapter whose `readSpec()` answers. `readSpec()` is null for an adapter built with an injected seam or a subclass, and the runtime gives no plan with `createAdapter`: a worker must be able to reproduce the adapter's checks exactly, or it is not used. A start that loads from the cache reads nothing, so it starts no pool.
- **How many.** By default `min(4, availableParallelism() − 1)` (`INDEX_POOL_MAX_WORKERS`), 0 on a one-core machine. `VAULT_INDEX_WORKERS` (both servers; `compose.yaml` passes it through) is read leniently: empty or `auto` is the default, `0` is off, a whole number N starts N workers whatever the vault's size, at most 16 (`INDEX_POOL_FORCED_MAX_WORKERS`; a larger N is lowered with a warning); anything else is the default with a warning. A warning goes to the log and, on the stdio server, to `brainstem_ping`'s `configWarnings`.
- **The pool's signature.** `startIndexPool(plan, spec)` (`src/vault/index-pool.ts`), with the test seams (`IndexPoolDeps`: the worker file, how a worker is started) on `plan.deps`, because `fill(…, workers)` is the only way into the pool and the tests go through `fill`. The read spec comes from the adapter the fill was given, so a pool always reads the vault the fill listed.
- **What a worker does.** `src/vault/index-worker.ts` builds its only reader with `LocalFSAdapter.forReading(spec)` and calls nothing but `batchRead` on it, then turns each note into an entry with `FrontmatterIndex.entryOf`, the derivation `fromNote` uses. It has no `fs` import of its own, so every path check of the main thread (`assertInsideRoot`, the reserved folder by name and identity, hidden folders, links, unlisted short names, the regular-file check) applies in the worker exactly as it does there. Its messages carry no absolute path and no raw error text: `failed` holds the vault-relative messages `batchRead` gives, and `error` and `init-failed` carry none.
- **Order.** The fill cuts what it must read into chunks of `MAX_BATCH` (20) paths, in listing order. Chunk ids follow that order; answers are kept until every chunk before them has been applied, then applied in order, so the index (its entries, their order, the version bumps, the progress calls and the unreadable paths) is the one an in-thread fill builds. A job goes to the ready worker with the fewest in hand, and no more than `2 × size` chunks are read ahead of the one applied next, so a note deleted during the fill is seen as an in-thread fill would see it. A structured clone copies every string; before an entry from a worker is applied, the strings an in-thread entry shares (the link kind, a tag that is the frontmatter's own string) are shared again, which keeps the pooled index within 2.3 % of the in-thread one's heap (13 % before).
- **Fallback.** Any problem with any worker — its file is missing, `new Worker` throws, it is not ready within 5 s (`INDEX_WORKER_START_MS`), it dies, answers `error` or `init-failed`, sends a message that cannot be read or a result whose lists are not lists — fails the whole pool at once: every worker is terminated and every chunk not yet answered is read on the main thread, by the code that read it before this release. A pool never fails a fill. `brainstem_ping` reports `index.workers` (`used`, `fellBack`) whenever the start's fill tried a pool. A fill that is stopped (the runtime closing) terminates the workers; the pool is closed in a `finally`.
- **Two files in the bundle.** The worker file is found beside the pool's own module (`index-worker.ts` from source, `index-worker.js` from a build), checked with `existsSync` before anything is started. The Claude Desktop bundle is therefore built from two entry points into `bundle/dist/`: `stdio-main.js` and `index-worker.js`; `scripts/bundle-pack.ts` refuses an archive without the second, and the licence collection covers both. The manifest's entry point is unchanged. The Docker image runs the compiled `dist/`, where the same rule finds `dist/vault/index-worker.js`; the Docker smoke proves from the image that a fill ran on worker threads.
- **The cost.** Peak memory during a pooled cold fill roughly doubles (369 to 373 MiB on one thread, 707 to 716 MiB with four workers, at 40,000 notes; see Consequences); nothing bounds it but the worker count, and `VAULT_INDEX_WORKERS=0` or a small N is the remedy on a small host. A worker that stays alive and never answers holds the fill as a hung in-thread read would; there is no per-chunk timeout.

### 2. The HTTP server starts from the index cache

ADR 0008's amendment of 2026-12-15 records the details; the decisions in short:

- **One sequence for both boots.** `createLocalRuntime` loads the cache, fills with its entries, settles against the disk, applies the save rules and starts the hourly save, in one function; the stdio server runs it in the background, the HTTP server awaits it before it listens. The cache's rules (a hint, never a source; never inside the vault; the racy window; the schema number) are unchanged.
- **The volume.** Under Docker the cache lives in a named volume, `brainstem-cache`, mounted at `/cache` (`BRAINSTEM_CACHE_HOME=/cache`), not a bind mount beside the vault, so a vault sync never carries it. `./brainstem down` keeps it; `docker compose --profile tunnel down -v`, or `docker volume rm <project>_brainstem-cache` after a stop, removes it. `BRAINSTEM_INDEX_CACHE=off` turns it off.
- **The key.** The vault is `/vault` in every container, so `compose.yaml` passes the host's vault path as `BRAINSTEM_CACHE_VAULT_ID`, which is mixed into the cache key when set: another vault starts another cache. Unset (the stdio server), the key is what it was, so existing caches stay valid.
- **What `/health` says.** `vault.indexCache`: `used` (this start took entries from the cache), `built` (the cache is on but gave this start nothing) or `off`. Nothing more on the public endpoint; the counts stay behind the bearer gate in `brainstem_ping`'s `index.cache`.
- **Stopping.** The save on close gets 2 s after up to 7 s of drain, inside the 10 s hard exit and Docker's 10 s stop grace; the save the boot waits for before listening gets the same 2 s. A save that does not fit is dropped and the previous file, only ever replaced by rename, stays.

### 3. The link graph is built after the boot

Once the index is ready — after the boot's own cache save, when it makes one — the runtime schedules one build of the link graph (`VaultGraph.warm()`, in a `setImmediate`), so the first `vault_links`, `vault_outline`, `vault_tags` or move after a start does not pay it. The build is the same work as before, done earlier, synchronously on the main thread: about 0.75 s at 40,000 notes. On the HTTP server it runs before the server listens (`main.ts` awaits the token store's I/O after the runtime returns, and the build comes first), so it is part of the start. On the stdio server, which answers while its index is built, a call that arrives during the build waits for it; a call that was already waiting for the index resumes before the scheduled build and builds the graph itself, and the scheduled build then finds nothing to do. `close()` cancels it if it has not run.

## Alternatives rejected

- **Parsing in the main thread, only faster.** The concurrent reads already removed the waiting; what is left of a cold fill is CPU work.
- **A worker that reads with its own `fs` calls.** It would need its own copy of every path check, and the two copies would drift. Reading through `LocalFSAdapter.forReading` keeps one implementation.
- **Applying answers as they arrive.** The index's order, its version bumps and its progress calls would then depend on thread timing; buffering until the next chunk in order costs at most `2 × size` chunks of memory.
- **A bind mount for the HTTP server's cache.** Beside the vault it would be picked up by a vault sync, and a bind mount's owner and permissions depend on the host.

## Consequences

Measured on one development machine, on the scale test's 40,000-note vault (`npm run test:scale`, three runs; 0.10.0 measured on the same machine):

- A cold build: 19.6 to 21.0 s in 0.10.0; 11.4 to 11.7 s on one thread now; 3.8 to 4.1 s with four workers, at a peak resident memory of 707 to 716 MiB against 369 to 373 MiB on one thread.
- The HTTP server's restart with a cache, until it listens: 1.70 to 1.74 s (three runs; the index is ready after 0.92 to 0.99 s, and the link graph's build takes the rest), where 0.10.0 always paid the cold build, 19.6 to 21.0 s, before it listened.
- A stdio start from the cache: 1.31 to 1.50 s (2.7 to 2.8 s in 0.10.0).
- The bundle carries one more file; `tests/bundle/build.test.ts` and `tests/scripts/bundle-verify.test.ts` check it, and `test:bundle` runs the stdio suite, worker test included, against the bundled server.
- Rollback is the previous release, or `VAULT_INDEX_WORKERS=0` for the pool alone, or `BRAINSTEM_INDEX_CACHE=off` for the cache.
