# ADR 0009 — The vault watcher holds one OS watch per folder

Date: 2026-12-10 · Status: accepted

## Context

The watcher behind `LocalFSAdapter.watch()` was chokidar, which puts one OS watch on every file it tracks. For a vault of about 37,700 notes in 76 folders that is about 37,800 watches, against a per-user limit of 65,536 on Linux that every other program (editors, sync tools, a second server on the same vault) shares; a machine near the limit fails with `ENOSPC` and the index stops following the disk. On macOS the same design opens one file per note.

## Decision

`FolderWatcher` (`src/storage/folder-watch.ts`) replaces chokidar. It keeps one non-recursive `fs.watch` per folder, the vault root included. An event only says that a folder changed: the folder is listed again, its entries are compared with what was known, and create, update and delete events are derived from that. Bursts are coalesced for a short time before the listing. New names enter only from a listing, never from an event's file name. The watcher only lists folders and `lstat`s entries and never opens a file; it never walks into an entry that is a link; names starting with a dot are skipped at any depth and the reserved name at the root. A folder's name comes from its parent's listing, and both `readdir` of the folder and `lstat` of a name inside it go through the folder if it was swapped for a link, so every route that reads a folder confirms it with one helper (`confirm`): a listing (initial scan, flush, polling pass), the `lstat`s of a flush whose names are all known, and a watch that reports an error. After reading, and before anything read is recorded, emitted or reported, the folder itself is `lstat`ed once more. Still a real directory: what was read is used. A link, a file or gone: what was read is discarded and the folder is removed as a vanished one (`delete` for what was known under it, watches closed). The `lstat` fails with another error (or the listing itself does): what was read is discarded, nothing is deleted, and the folder stays tracked with its watch and what was known (a new folder: nothing recorded and no recursion below it); it counts in `failed`, the error is reported once, and it is tried again by its own next event, the next polling pass and its parent's next listing, without its watch being reopened; the first confirmed listing reconciles it normally, so files that were there all along are reported as created. The vault root is checked for being gone only: it is the real path the caller gave, not a name from a listing. A swap after the check, or of an ancestor, is caught when the ancestor is next listed, because `lstat` follows links in the middle of a path; until then paths below it can be reported. A handler that throws is reported through `onError` and never stops the batch; an `onError` that throws is swallowed. A folder whose watch cannot be set up or fails is counted in the stats (`watchStats()`) and the rest keep working. Polling mode (`watchPollMs`) is the same listing done on a timer instead of on events. chokidar is removed from the dependencies.

## Alternatives rejected

- `fs.watch` with `recursive: true`: on Linux it is implemented with per-file watches, so it does not reduce the count.
- A native-addon watcher: an addon cannot ship in the single-file bundle.
- Keeping chokidar behind a switch: two code paths to test and keep in step for no gain.

## Consequences

- Watches fall from one per file to one per folder; `watchStats()` reports the folders tracked and, in `failed`, how many have no live watch (events mode) or a last listing that failed or could not be confirmed (both modes, until a later listing is confirmed).
- Native events on macOS stay untested in CI (the runners deliver none); polling and an injected watch seam cover the logic there.
- A missed event is repaired by the periodic reconcile pass, as before.
- A file created and removed again before its new folder has been listed is never reported.
- Rollback is the previous release.
