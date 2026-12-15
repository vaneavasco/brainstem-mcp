/**
 * vault_search with `sort` "relevance" or "recent": count the matching lines of every candidate,
 * rank the files, then fetch the lines of only as many top files as the answer can show.
 */

import {
  CLIENT_SAFE_RESULT_CHARS,
  MAX_SEARCH_LINES_PER_FILE,
  MAX_SEARCH_PATHS,
  MAX_SEARCH_RANK_STATS,
  MAX_SEARCH_RESULTS,
} from '../storage/limits.ts';
import type { Match, SearchOpts, StorageAdapter } from '../storage/types.ts';
import { roomBeside } from '../vault/budget.ts';
import type { FrontmatterIndex, IndexEntry } from '../vault/frontmatter-index.ts';
import type { VaultGraph } from '../vault/graph.ts';
import {
  type CandidateOpts,
  computeCandidates,
  filterPassingPaths,
  groupByFile,
  matchesGlob,
  zeroHitsHint,
} from './search-candidates.ts';

/** The order of a `vault_search` result. */
export type SearchSort = 'relevance' | 'recent' | 'path';

/** What cut a ranked search that found something: the caller's `limit`, the character budget,
 *  only the lines-per-file cap, or lines that went away between the count and the line pass. */
export type RankedCutBy = 'limit' | 'budget' | 'perFile' | 'changed';

const RANKED_BY: Record<Exclude<SearchSort, 'path'>, string> = {
  relevance: 'the notes with the most matching lines first',
  recent: 'the most recently modified notes first',
};

/** The hint of a ranked search that was cut (ADR 0007: a cut is never silent): what was shown,
 *  of how much, how it was ranked, and what would help for that cause. */
export function rankedHint(
  shown: number,
  matchedLines: number,
  matchedFiles: number,
  sort: Exclude<SearchSort, 'path'>,
  cutBy: RankedCutBy,
  limit: number,
): string {
  const n = (x: number) => x.toLocaleString('en-US');
  const what = `${n(shown)} of ${n(matchedLines)} matching lines in ${n(matchedFiles)} ${matchedFiles === 1 ? 'note' : 'notes'} shown, ${RANKED_BY[sort]}`;
  const narrow =
    'narrow with pathPrefix, tags, where or glob, or search for something more specific';
  if (cutBy === 'budget') {
    return `${what}; more did not fit the result size: ${narrow}. A higher limit does not help.`;
  }
  if (cutBy === 'perFile') {
    return `${what}, at most ${MAX_SEARCH_LINES_PER_FILE} lines per note: read a note for the rest, or search for something more specific.`;
  }
  if (cutBy === 'changed') {
    return `${what}; some notes changed while they were searched: search again.`;
  }
  return limit < MAX_SEARCH_RESULTS
    ? `${what}: raise limit (up to ${MAX_SEARCH_RESULTS}), ${narrow}.`
    : `${what}: ${narrow}.`;
}

/**
 * First pass of a ranked search: the number of matching lines in every file the filter lets
 * through. With `where`/`tags`/`glob`, the candidate notes come first, as for `sort: "path"`, and
 * are counted in chunks of MAX_SEARCH_PATHS; when there are more candidates than one list may
 * carry (MAX_QUERY_ROWS), one count over the whole scope is filtered by the passing set. Counting
 * has no line limit, so the scan cap of a path-ordered search does not apply here.
 */
async function countCandidates(
  adapter: StorageAdapter,
  index: FrontmatterIndex,
  graph: VaultGraph,
  query: string,
  countOpts: SearchOpts,
  candidateOpts: CandidateOpts | null,
): Promise<{ counts: Map<string, number>; noCandidates: boolean }> {
  if (candidateOpts === null) {
    return { counts: await adapter.searchCounts(query, countOpts), noCandidates: false };
  }
  const candidates = computeCandidates(index, graph, candidateOpts);
  const counts = new Map<string, number>();
  if (candidates.incomplete) {
    const all = await adapter.searchCounts(query, countOpts);
    const entries = [...all.keys()]
      .map((p) => index.get(p))
      // a path the index does not track is not a markdown note (tags/where can never apply)
      .filter((e): e is IndexEntry => e !== undefined);
    for (const p of filterPassingPaths(entries, graph, candidateOpts)) {
      if (candidateOpts.glob && !matchesGlob(p, candidateOpts.glob, candidateOpts.pathPrefix))
        continue;
      const count = all.get(p);
      if (count !== undefined) counts.set(p, count);
    }
    return { counts, noCandidates: false };
  }
  if (candidates.paths.length === 0) return { counts, noCandidates: true };
  for (let i = 0; i < candidates.paths.length; i += MAX_SEARCH_PATHS) {
    const chunk = candidates.paths.slice(i, i + MAX_SEARCH_PATHS);
    for (const [p, count] of await adapter.searchCounts(query, { ...countOpts, paths: chunk })) {
      counts.set(p, count);
    }
  }
  return { counts, noCandidates: false };
}

interface RankedFile {
  path: string;
  count: number;
  /** ISO 8601; '' when unknown, which ranks as the oldest. */
  modifiedAt: string;
}

/**
 * Orders the counted files. `relevance`: the most matching lines first, then the most recently
 * modified, then the path; `recent`: the most recently modified first, then the path. A note's
 * time is its index entry's; a file the index does not hold is statted, at most
 * MAX_SEARCH_RANK_STATS of them (taken in path order); the rest, and a failed stat, rank oldest.
 */
async function rankFiles(
  adapter: StorageAdapter,
  index: FrontmatterIndex,
  counts: Map<string, number>,
  sort: Exclude<SearchSort, 'path'>,
): Promise<RankedFile[]> {
  const byPath = (a: RankedFile, b: RankedFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const files: RankedFile[] = [];
  const unindexed: RankedFile[] = [];
  for (const [p, count] of counts) {
    const modifiedAt = index.get(p)?.modifiedAt;
    const file = { path: p, count, modifiedAt: modifiedAt ?? '' };
    files.push(file);
    if (modifiedAt === undefined) unindexed.push(file);
  }
  await Promise.all(
    unindexed
      .sort(byPath)
      .slice(0, MAX_SEARCH_RANK_STATS)
      .map(async (file) => {
        file.modifiedAt = (await adapter.modifiedAt(file.path).catch(() => null)) ?? '';
      }),
  );
  return files.sort(
    (a, b) =>
      (sort === 'relevance' ? b.count - a.count : 0) ||
      (a.modifiedAt === b.modifiedAt ? 0 : a.modifiedAt < b.modifiedAt ? 1 : -1) ||
      byPath(a, b),
  );
}

/**
 * Second pass of a ranked search: the lines of only as many top files as `max` lines can show,
 * at most MAX_SEARCH_LINES_PER_FILE of each (its first ones), in rank order and line order
 * within a file. A file that changed since it was counted may give fewer lines, or none (one
 * that gives none is left out); it never gives more than its count.
 */
async function fetchRankedLines(
  adapter: StorageAdapter,
  query: string,
  lineOpts: SearchOpts,
  ranked: RankedFile[],
  max: number,
): Promise<{ matches: Match[]; expected: number }> {
  const top: RankedFile[] = [];
  let expected = 0;
  for (const file of ranked) {
    if (expected >= max) break;
    top.push(file);
    expected += Math.min(file.count, MAX_SEARCH_LINES_PER_FILE);
  }
  expected = Math.min(expected, max);
  if (top.length === 0) return { matches: [], expected };
  const fetched = await adapter.search(query, {
    ...lineOpts,
    paths: top.map((file) => file.path),
    limit: top.length * MAX_SEARCH_LINES_PER_FILE,
    maxPerFile: MAX_SEARCH_LINES_PER_FILE,
  });
  const linesOf = new Map<string, Match[]>();
  for (const m of fetched) {
    const forPath = linesOf.get(m.path);
    if (forPath) forPath.push(m);
    else linesOf.set(m.path, [m]);
  }
  const matches: Match[] = [];
  for (const file of top) {
    // Never more than the file's own count, even if it gained lines since it was counted: so
    // `total` never exceeds `matchedLines`, and `truncated` stays true to what was counted.
    const room = Math.min(file.count, MAX_SEARCH_LINES_PER_FILE, max - matches.length);
    matches.push(...(linesOf.get(file.path) ?? []).slice(0, room));
    if (matches.length >= max) break;
  }
  return { matches, expected };
}

export interface RankedSearchArgs {
  query: string;
  regex: boolean | undefined;
  max: number;
  sort: Exclude<SearchSort, 'path'>;
  baseOpts: SearchOpts;
  candidateOpts: CandidateOpts | null;
}

/** `vault_search` with `sort` "relevance" or "recent": count, rank, then fetch the lines. */
export async function searchRanked(
  adapter: StorageAdapter,
  index: FrontmatterIndex,
  graph: VaultGraph,
  { query, regex, max, sort, baseOpts, candidateOpts }: RankedSearchArgs,
): Promise<Record<string, unknown>> {
  const { limit: _limit, ...scopeOpts } = baseOpts;
  const { counts, noCandidates } = await countCandidates(
    adapter,
    index,
    graph,
    query,
    scopeOpts,
    candidateOpts,
  );
  let matchedLines = 0;
  for (const count of counts.values()) matchedLines += count;
  const matchedFiles = counts.size;
  const ranked = await rankFiles(adapter, index, counts, sort);
  const fetched = await fetchRankedLines(adapter, query, scopeOpts, ranked, max);
  let matches = fetched.matches;

  const group = (ms: Match[]) =>
    groupByFile(ms).map((file) => ({
      path: file.path,
      count: counts.get(file.path) ?? file.matches.length,
      matches: file.matches,
    }));
  // As for a path-ordered search: keep the longest run of hits whose grouped rendering fits
  // beside the rest of the result, the longest hint it can carry included.
  const room = roomBeside(
    {
      query,
      regex: true,
      files: [],
      total: matches.length,
      matchedFiles,
      matchedLines,
      truncated: true,
      hint: (['limit', 'budget', 'perFile', 'changed'] as const)
        .map((cause) => rankedHint(matches.length, matchedLines, matchedFiles, sort, cause, 1))
        .reduce((a, b) => (b.length > a.length ? b : a)),
    },
    CLIENT_SAFE_RESULT_CHARS,
  );
  const weight = (count: number) => JSON.stringify(group(matches.slice(0, count))).length;
  let byBudget = false;
  if (weight(matches.length) > room) {
    byBudget = true;
    let low = 0;
    let high = matches.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (weight(mid) <= room) low = mid;
      else high = mid - 1;
    }
    matches = matches.slice(0, low);
  }

  const truncated = matches.length < matchedLines;
  const cutBy: RankedCutBy = byBudget
    ? 'budget'
    : fetched.matches.length < fetched.expected
      ? 'changed'
      : fetched.matches.length >= max
        ? 'limit'
        : 'perFile';
  return {
    query,
    regex: regex === true,
    files: group(matches),
    total: matches.length,
    matchedFiles,
    matchedLines,
    truncated,
    ...(matchedLines === 0
      ? { hint: zeroHitsHint({ regex: regex === true, noCandidates, truncated: false }) }
      : truncated
        ? { hint: rankedHint(matches.length, matchedLines, matchedFiles, sort, cutBy, max) }
        : {}),
  };
}
