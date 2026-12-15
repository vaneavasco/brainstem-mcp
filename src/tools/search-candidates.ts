/**
 * What vault_search's two orders share: the candidate notes a `tags`/`where`/`glob` filter lets
 * through, the grouping of hits per file, and the hint for a search that found nothing.
 */

import picomatch from 'picomatch';
import { MAX_QUERY_ROWS } from '../storage/limits.ts';
import { normalizeVaultPath } from '../storage/path-policy.ts';
import type { Match } from '../storage/types.ts';
import type { FrontmatterIndex, IndexEntry } from '../vault/frontmatter-index.ts';
import type { VaultGraph } from '../vault/graph.ts';
import type { Cond, Query } from '../vault/query.ts';
import { matchEntries } from '../vault/query.ts';

/** Attached only when a search found nothing, and only with advice that is true for that call:
 *  which of the caller's own choices could explain the empty result, never a generic tip. */
export function zeroHitsHint(why: {
  regex: boolean;
  noCandidates: boolean;
  truncated: boolean;
}): string {
  if (why.noCandidates) {
    return 'No note passed the tags/where/glob filter, so no text was searched: check the filter with vault_query (countOnly) before changing the words.';
  }
  if (why.truncated) {
    return 'No matches in the part of the vault that was scanned before the scan limit: narrow the search with pathPrefix, tags or where.';
  }
  if (why.regex) {
    return 'No matches for this regular expression: it is matched per line; try a simpler pattern or a literal search.';
  }
  return 'No matches: this is a literal substring search. Try a spelling variant or a shorter word.';
}

export interface CandidateOpts {
  tags?: Query['tags'];
  where?: Cond[];
  pathPrefix?: string;
  glob?: string;
}

/** The `where`/`tags`/`pathPrefix` portion of `CandidateOpts` as a `Query` for `matchEntries`
 *  (glob is applied separately — the query engine doesn't know about it). Shared by candidate-list
 *  computation and by the single-entry re-check used when the candidate list itself was
 *  truncated (see `filterPassingPaths` below). */
export function filterQuery(opts: CandidateOpts, limit: number): Query {
  return {
    ...(opts.where ? { where: opts.where } : {}),
    ...(opts.tags ? { tags: opts.tags } : {}),
    ...(opts.pathPrefix !== undefined ? { pathPrefix: opts.pathPrefix } : {}),
    limit,
  };
}

export function matchesGlob(p: string, glob: string, pathPrefix?: string): boolean {
  const base = normalizeVaultPath(pathPrefix ?? '');
  const matcher = picomatch(glob, { dot: false });
  return matcher(base === '' ? p : p.slice(base.length + 1));
}

export interface Candidates {
  /** The first MAX_QUERY_ROWS candidate paths from matchEntries, already glob-filtered. */
  paths: string[];
  /** True when more than MAX_QUERY_ROWS notes matched: `paths` is then only a slice of the
   *  candidate set and cannot be trusted as exhaustive, neither for the path-list strategies nor
   *  for the "total" reported to the caller. */
  incomplete: boolean;
}

/**
 * Resolves `tags`/`where`/`glob` into a concrete list of candidate paths to search, by filtering
 * the in-memory index the same way `vault_query` does (§4.7) rather than re-implementing
 * filtering here. Glob matches candidate paths the same way `vault_list` does: relative to
 * `pathPrefix` when given, else relative to the vault root.
 */
export function computeCandidates(
  index: FrontmatterIndex,
  graph: VaultGraph,
  opts: CandidateOpts,
): Candidates {
  // matchEntries, not evaluateQuery: a presented query result is cut by a row limit AND by a
  // character budget, and a candidate list cut by either silently loses matches.
  const matched = matchEntries(index.all(), graph, filterQuery(opts, MAX_QUERY_ROWS));
  let paths = matched.slice(0, MAX_QUERY_ROWS).map((entry) => entry.path);
  const glob = opts.glob;
  if (glob) paths = paths.filter((p) => matchesGlob(p, glob, opts.pathPrefix));
  return { paths, incomplete: matched.length > MAX_QUERY_ROWS };
}

/** Which of `entries` pass the `where`/`tags`/`pathPrefix` filter: every one of them. */
export function filterPassingPaths(
  entries: IndexEntry[],
  graph: VaultGraph,
  opts: CandidateOpts,
): Set<string> {
  return new Set(
    matchEntries(entries, graph, filterQuery(opts, MAX_QUERY_ROWS)).map((entry) => entry.path),
  );
}

export function groupByFile(
  matches: Match[],
): { path: string; matches: { line: number; text: string }[] }[] {
  const byPath = new Map<string, { line: number; text: string }[]>();
  for (const m of matches) {
    const forPath = byPath.get(m.path);
    if (forPath) forPath.push({ line: m.line, text: m.text });
    else byPath.set(m.path, [{ line: m.line, text: m.text }]);
  }
  return [...byPath.entries()].map(([p, ms]) => ({ path: p, matches: ms }));
}
