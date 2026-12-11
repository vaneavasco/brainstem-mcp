/**
 * Pure helpers of the vault watcher (`folder-watch.ts`): path arithmetic, error codes, what an
 * `lstat` says. Nothing here touches a watcher's state; the public entry is `folder-watch.ts`,
 * which re-exports `isWatchIgnoredPath`.
 */
import type { BigIntStats, Stats } from 'node:fs';
import { isReservedName } from './path-policy.ts';

export type Kind = 'file' | 'dir';

/** True for a vault-relative path (forward slashes) the watcher never reports or enters. */
export function isWatchIgnoredPath(rel: string): boolean {
  const segments = rel.split('/');
  if (segments.some((segment) => segment.startsWith('.'))) return true;
  return isReservedName(segments[0] as string);
}

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** The error says the path is not there (or a part of it is not a folder). */
export function isGone(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** `dev:ino` from a `bigint` lstat; null for plain stats or a file number of 0. */
export function identityOf(st: Stats | BigIntStats): string | null {
  if (typeof st.ino !== 'bigint' || st.ino === 0n) return null;
  return `${st.dev}:${st.ino}`;
}

/** What the watcher tracks an `lstat`ed entry as: a regular file, a real folder, or neither. */
export function kindOf(st: Stats | BigIntStats): Kind | null {
  return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : null;
}

export function childRel(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

/** [parent's rel, own name] of a non-root folder. */
export function splitRel(rel: string): [string, string] {
  const slash = rel.lastIndexOf('/');
  return slash < 0 ? ['', rel] : [rel.slice(0, slash), rel.slice(slash + 1)];
}

/** Orders by vault-relative path, so a parent comes before everything below it. */
export const byRel = (a: { rel: string }, b: { rel: string }): number =>
  a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;

/** The error for a link or a file found where a folder was. */
export function notAFolder(): Error {
  return Object.assign(new Error('A link or a file is where a folder was.'), { code: 'ENOTDIR' });
}

/** The error reported for a sub-folder found replaced during its own first listing. */
export function replacedError(): Error {
  return Object.assign(new Error('A folder was replaced while it was listed for the first time.'), {
    code: 'EREPLACED',
  });
}
