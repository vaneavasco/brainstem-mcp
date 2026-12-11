/**
 * The watcher's reads below the vault path, the check after each as a type, and folder identities.
 *
 * Owns: `Identity`'s switch-off (`off`); nothing else. With `folder-watch-root.ts` (the vault
 * path's own looks) and `folder-watch-watches.ts` (`fs.watch`) this is the only module that
 * touches the disk (the seam guard checks it): `Reads` for every read a job uses, and
 * `Identity.compare`'s re-reads, which decide only same, replaced or gone and stop once the watcher
 * is closed. A read of `Reads` comes back `Sealed`; the value inside is reached only through
 * `Gate.open`, which first asks whether the folder may still be acted on. A sub-flow whose caller
 * acts on the same folder with its result returns `Sealed` too (`sealed`, no extra microtask turn).
 * Where a caller does not need a result, what follows the `await` is a step of `Gate.steps`, which
 * makes the check before each step.
 * The type proves that a narrowing happened, not that it was the right one: a cast, a result
 * carried past another `await`, the wrong folder or scope, and a raw `fs` call all compile (the
 * seam guard refuses raw calls in other modules; the scenario test covers the rest).
 * May ask: whether the watcher is closed, whether a folder is the one tracked under its path, and
 * the vault folder's rule (`GateDeps.blocks`, which is `VaultRoot.blocks`).
 * Never: records, emits or reports anything; `Identity` writes `identity` only when it switches
 * identities off. An `await` whose result is not used is the last statement of a step or of its
 * function, or is followed only by `return`.
 */
import { type BigIntStats, type Dirent, promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import { identityOf, isGone, type Kind, kindOf, notAFolder } from './folder-watch-helpers.ts';
import type { Folder } from './folder-watch-state.ts';

declare const sealedBrand: unique symbol;
/** What an `await` on behalf of a folder brought back; opened only by `Gate.open`. */
export interface Sealed<T> {
  readonly [sealedBrand]: T;
}
type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: unknown };

/** What `Gate.open` gives: the value, the read's error, or nothing (the folder may not be acted
 *  on any more: the watcher is closed, the folder dropped, or the vault folder lost). */
export type Look<T> =
  | { readonly kind: 'seen'; readonly value: T }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'off' };

/** What a folder must still be for its caller to go on: `tracked` (the one tracked under its
 *  path, the watcher open), `self` (and a look at the folder itself is allowed: the vault folder
 *  always, any other only while the vault folder is not lost), `below` (and the vault folder is
 *  not lost: something below the folder is read or recorded). */
export type Scope = 'tracked' | 'self' | 'below';

/** A value computed after an `await`, for a caller that acts on the same folder with it. */
export function sealed<T>(value: T): Sealed<T> {
  return { ok: true, value } as Outcome<T> as unknown as Sealed<T>;
}

function seal<T>(read: Promise<T>): Promise<Sealed<T>> {
  return read.then(sealed, (error: unknown) => ({ ok: false, error }) as unknown as Sealed<T>);
}

/** What one `lstat` of a name found. `identity` only in events mode. */
export type Probe =
  | { state: 'found'; kind: Kind | null; stamp: string; identity: string | null }
  | { state: 'gone' }
  | { state: 'error'; error: unknown };

/** One step of `Gate.steps`: something to do, or to start and wait for. */
export type Step = () => Promise<unknown> | undefined;

export interface GateDeps {
  closed(): boolean;
  /** `folder` is the one tracked under its path. */
  holds(folder: Folder): boolean;
  /** The vault folder's rule: may `folder` not be looked at (`self`) or below (`below`)? */
  blocks(folder: Folder, scope: 'self' | 'below'): boolean;
}

export class Gate {
  readonly #deps: GateDeps;

  constructor(deps: GateDeps) {
    this.#deps = deps;
  }

  /** May the caller still act on `folder` as `scope` says? */
  check(folder: Folder, scope: Scope): boolean {
    if (this.#deps.closed() || !this.#deps.holds(folder)) return false;
    return scope === 'tracked' || !this.#deps.blocks(folder, scope);
  }

  /** THE check after an `await`; write it in the awaiting expression,
   *  `gate.open(folder, 'self', await reads.list(folder))`, so nothing comes between the check
   *  and the use. A failed read is checked as `tracked` whatever `scope` says: its error is
   *  about the folder itself, and deciding it (gone, unconfirmed) reads nothing below it. */
  open<T>(folder: Folder, scope: Scope, result: Sealed<T>): Look<T> {
    const outcome = result as unknown as Outcome<T>;
    if (!this.check(folder, outcome.ok ? scope : 'tracked')) return { kind: 'off' };
    return outcome.ok
      ? { kind: 'seen', value: outcome.value }
      : { kind: 'failed', error: outcome.error };
  }

  /** Runs `steps` in order, checking `scope` before each, and stops at the first check that
   *  fails. A step that returns nothing is not awaited, so it costs no microtask turn. */
  async steps(folder: Folder, scope: Scope, steps: Iterable<Step>): Promise<void> {
    for (const step of steps) {
      if (!this.check(folder, scope)) return;
      const running = step();
      if (running) await running;
    }
  }
}

/** The watcher's reads of folders and of their entries. */
export class Reads {
  readonly #events: boolean;
  readonly #closed: () => boolean;
  readonly #concurrency: number;

  constructor(events: boolean, closed: () => boolean, concurrency: number) {
    this.#events = events;
    this.#closed = closed;
    this.#concurrency = concurrency;
  }

  /** `readdir` of the folder, with file types. */
  list(folder: Folder): Promise<Sealed<Dirent[]>> {
    return seal(fs.readdir(folder.abs, { withFileTypes: true }));
  }

  /** `lstat` of the folder itself: `bigint` in events mode, so its identity can be read. */
  self(folder: Folder): Promise<Sealed<Stats | BigIntStats>> {
    return seal(this.#lstat(folder.abs));
  }

  /** One `lstat` of the entry `name` of `folder`; nothing is recorded or reported here. */
  async probe(folder: Folder, name: string): Promise<Sealed<Probe>> {
    try {
      return sealed(found(await this.#lstat(path.join(folder.abs, name))));
    } catch (error) {
      return sealed(notFound(error));
    }
  }

  /** One `lstat` per name (bounded concurrency); none is started once the watcher is closed. */
  async stampAll(folder: Folder, names: readonly string[]): Promise<Sealed<Map<string, Probe>>> {
    const out = new Map<string, Probe>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < names.length && !this.#closed()) {
        const name = names[next++] as string;
        out.set(name, await this.#probe(path.join(folder.abs, name)));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.#concurrency, names.length) }, worker));
    return sealed(out);
  }

  #lstat(abs: string): Promise<Stats | BigIntStats> {
    return this.#events ? fs.lstat(abs, { bigint: true }) : fs.lstat(abs);
  }

  async #probe(abs: string): Promise<Probe> {
    try {
      return found(await this.#lstat(abs));
    } catch (error) {
      return notFound(error);
    }
  }
}

/** What a fresh look at a folder's path says about the folder recorded there. */
export type Sameness = 'same' | 'replaced' | { readonly gone: unknown };

/** Events mode: folder identities (`dev:ino`), and their switch-off on a disk without stable ones.
 *  Owns `off`; writes `identity` of every folder when it switches them off. */
export class Identity {
  readonly #closed: () => boolean;
  readonly #folders: () => Iterable<Folder>;
  #off = false;

  constructor(closed: () => boolean, folders: () => Iterable<Folder>) {
    this.#closed = closed;
    this.#folders = folders;
  }

  /** Set when three `lstat`s of one folder in a row gave three different identities: the disk has
   *  no stable `dev:ino`, so identities are no longer recorded or compared, and nothing is
   *  reported. A replaced folder is then not noticed by the watcher at all (its events go to the
   *  old watch); the caller's timed reconcile repairs the index. */
  get off(): boolean {
    return this.#off;
  }

  /** The identity to record from `st`; null once identities are off. */
  of(st: Stats | BigIntStats): string | null {
    return this.#off ? null : identityOf(st);
  }

  /**
   * Does `fresh`, an identity just read at `folder.abs`, show that the folder there is not the one
   * recorded? A different identity is read twice more before anyone acts on it. The two re-reads
   * agree: that is the folder there now (`replaced` if it is not the recorded one; it may have
   * been replaced twice). All three differ: the disk gives no stable identity, and identities are
   * switched off for this watcher (`off`), with nothing reported. Otherwise nothing is decided
   * now (`same`). A re-read that fails as gone, or finds a link or a file there, says the folder
   * is gone.
   */
  async compare(folder: Folder, fresh: string | null): Promise<Sealed<Sameness>> {
    if (this.#off || folder.identity === null || fresh === null) return sealed('same');
    if (fresh === folder.identity) return sealed('same');
    const reread: (string | null)[] = [];
    for (let i = 0; i < 2; i++) {
      if (this.#closed()) return sealed('same'); // nothing more is read once the watcher is closed
      let st: BigIntStats;
      try {
        st = await fs.lstat(folder.abs, { bigint: true });
      } catch (error) {
        return sealed(isGone(error) ? { gone: error } : 'same');
      }
      // A link or a file there now: no folder at all, whatever its identity.
      if (!st.isDirectory()) return sealed({ gone: notAFolder() });
      reread.push(identityOf(st));
    }
    const [second, third] = reread;
    if (second === third) return sealed(second === folder.identity ? 'same' : 'replaced');
    if (fresh !== second && fresh !== third) {
      this.#off = true;
      for (const f of this.#folders()) f.identity = null;
    }
    return sealed('same');
  }
}

function found(st: Stats | BigIntStats): Probe {
  return {
    state: 'found',
    kind: kindOf(st),
    // A `bigint` lstat (events mode) gives the modification time to the nanosecond where the disk
    // keeps it; its `mtimeMs` is whole milliseconds.
    stamp: `${st.size}:${'mtimeNs' in st ? st.mtimeNs : st.mtimeMs}`,
    identity: identityOf(st),
  };
}

function notFound(error: unknown): Probe {
  return isGone(error) ? { state: 'gone' } : { state: 'error', error };
}
