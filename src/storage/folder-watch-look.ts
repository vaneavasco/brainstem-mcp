/**
 * The check after every disk read the watcher makes for a folder, as a type.
 *
 * Owns: no state. `Reads` is the only place that lists or `lstat`s below the vault path; each of
 * its reads comes back `Sealed`, and the only way to the value inside is `Gate.open`, which first
 * asks whether the folder may still be acted on. A sub-flow whose caller acts on the same folder
 * with its result returns `Sealed` too (`sealed`, no extra microtask turn). Where a caller does not
 * need a result (adding a sub-folder, bringing a folder in line), what follows the `await` is a
 * step of `Gate.steps`, which makes the check before each step.
 * May ask: whether the watcher is closed, whether a folder is still the one tracked under its path,
 * and the vault folder's rule (`Vault.blocks`).
 * Never: records, emits or reports anything; an `await` whose result is not used is the last
 * statement of a step or of its function, or is followed only by `return`.
 */
import { type BigIntStats, type Dirent, promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import { identityOf, isGone, type Kind, kindOf } from './folder-watch-helpers.ts';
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

  constructor(events: boolean, closed: () => boolean) {
    this.#events = events;
    this.#closed = closed;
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
  async stampAll(
    folder: Folder,
    names: readonly string[],
    concurrency: number,
  ): Promise<Sealed<Map<string, Probe>>> {
    const out = new Map<string, Probe>();
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < names.length && !this.#closed()) {
        const name = names[next++] as string;
        out.set(name, await this.#probe(path.join(folder.abs, name)));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, worker));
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
