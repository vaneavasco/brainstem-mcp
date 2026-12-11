import { describe, expect, it } from 'vitest';
import {
  aliveTick,
  allClosed,
  breakAbandoned,
  breakHandled,
  type DirWatchHandle,
  type ListingState,
  listedOnce,
  listingConfirmed,
  listingFailed,
  resumeReported,
  startingWatch,
  unconfirmed,
  vaultFolderReplaced,
  type WatchState,
  type WatchStep,
  watchBroke,
  watchFailed,
  watchOpened,
} from '../../src/storage/folder-watch-state.ts';

/**
 * The watch state's transitions as a table: every state against every event, the next state and
 * what is reported. Read down a column to learn the episode rules:
 * - a failure opens an episode and is reported once, when it opens (`down`, report `failure`);
 * - within an episode a further break or failed opening is silent and sets the count back;
 * - the first tick that finds the watch opened again alive reports the resume (`resume`), once;
 * - `settleTicks` (here 3) such ticks in a row end the episode (`live`).
 *
 * States are written short: `live@h1` is watching with handle h1; `down` / `down+r` an episode
 * without a watch, before / after its resume was reported; `back@h1 2+r` an episode with its
 * watch h1 opened again, alive on 2 ticks, resume reported.
 */

const handle = (name: string): DirWatchHandle & { name: string } => ({
  name,
  on: () => undefined,
  close: () => undefined,
});
const h1 = handle('h1');
const h2 = handle('h2');
const SETTLE = 3;

const STATES: Record<string, WatchState> = {
  polled: { kind: 'polled' },
  none: { kind: 'none' },
  broken: { kind: 'broken' },
  'live@h1': { kind: 'live', handle: h1 },
  down: { kind: 'down', resumed: false },
  'down+r': { kind: 'down', resumed: true },
  'back@h1 0': { kind: 'back', handle: h1, held: 0, resumed: false },
  'back@h1 0+r': { kind: 'back', handle: h1, held: 0, resumed: true },
  'back@h1 1+r': { kind: 'back', handle: h1, held: 1, resumed: true },
  'back@h1 2+r': { kind: 'back', handle: h1, held: 2, resumed: true },
};

function show(state: WatchState): string {
  const at = (h: DirWatchHandle) => `@${(h as { name?: string }).name}`;
  switch (state.kind) {
    case 'live':
      return `live${at(state.handle)}`;
    case 'down':
      return state.resumed ? 'down+r' : 'down';
    case 'back':
      return `back${at(state.handle)} ${state.held}${state.resumed ? '+r' : ''}`;
    default:
      return state.kind;
  }
}

const step = (s: WatchStep): string => (s.report ? `${show(s.watch)} !${s.report}` : show(s.watch));

/** One row per state: the event's outcome, `next state` or `next state !report`. */
type Column = Record<keyof typeof STATES, string>;

const columns: [string, (s: WatchState) => string, Column][] = [
  [
    'a watch opened (h2)',
    (s) => show(watchOpened(s, h2)),
    {
      polled: 'polled',
      none: 'live@h2',
      broken: 'live@h2',
      'live@h1': 'live@h2',
      down: 'back@h2 0',
      'down+r': 'back@h2 0+r',
      'back@h1 0': 'back@h2 0',
      'back@h1 0+r': 'back@h2 0+r',
      'back@h1 1+r': 'back@h2 0+r',
      'back@h1 2+r': 'back@h2 0+r',
    },
  ],
  [
    'a watch could not be opened',
    (s) => step(watchFailed(s)),
    {
      polled: 'polled',
      none: 'down !failure',
      broken: 'down !failure',
      'live@h1': 'down !failure',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'down',
      'back@h1 0+r': 'down+r',
      'back@h1 1+r': 'down+r',
      'back@h1 2+r': 'down+r',
    },
  ],
  [
    'the watch broke (at once)',
    (s) => show(watchBroke(s)),
    {
      polled: 'polled',
      none: 'none',
      broken: 'broken',
      'live@h1': 'broken',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'down',
      'back@h1 0+r': 'down+r',
      'back@h1 1+r': 'down+r',
      'back@h1 2+r': 'down+r',
    },
  ],
  [
    'the break was handled, folder confirmed',
    (s) => step(breakHandled(s, true)),
    {
      polled: 'polled',
      none: 'down !failure',
      broken: 'down !failure',
      'live@h1': 'back@h1 0 !failure',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'back@h1 0',
      'back@h1 0+r': 'back@h1 0+r',
      'back@h1 1+r': 'back@h1 1+r',
      'back@h1 2+r': 'back@h1 2+r',
    },
  ],
  [
    'the break was handled, confirmation failed (its own report stands)',
    (s) => step(breakHandled(s, false)),
    {
      polled: 'polled',
      none: 'down',
      broken: 'down',
      'live@h1': 'back@h1 0',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'back@h1 0',
      'back@h1 0+r': 'back@h1 0+r',
      'back@h1 1+r': 'back@h1 1+r',
      'back@h1 2+r': 'back@h1 2+r',
    },
  ],
  [
    'the break job ended before its report',
    (s) => show(breakAbandoned(s)),
    {
      polled: 'polled',
      none: 'none',
      broken: 'none',
      'live@h1': 'live@h1',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'back@h1 0',
      'back@h1 0+r': 'back@h1 0+r',
      'back@h1 1+r': 'back@h1 1+r',
      'back@h1 2+r': 'back@h1 2+r',
    },
  ],
  [
    'every watch closed (the vault folder lost)',
    (s) => show(allClosed(s)),
    {
      polled: 'polled',
      none: 'none',
      broken: 'none',
      'live@h1': 'none',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'down',
      'back@h1 0+r': 'down+r',
      'back@h1 1+r': 'down+r',
      'back@h1 2+r': 'down+r',
    },
  ],
  [
    'a retry tick found the watch alive',
    (s) => step(aliveTick(s, SETTLE)),
    {
      polled: 'polled',
      none: 'none',
      broken: 'broken',
      'live@h1': 'live@h1',
      down: 'down',
      'down+r': 'down+r',
      'back@h1 0': 'back@h1 1+r !resume',
      'back@h1 0+r': 'back@h1 1+r',
      'back@h1 1+r': 'back@h1 2+r',
      'back@h1 2+r': 'live@h1',
    },
  ],
  [
    'the resume was reported otherwise (the vault folder found again)',
    (s) => show(resumeReported(s)),
    {
      polled: 'polled',
      none: 'none',
      broken: 'broken',
      'live@h1': 'live@h1',
      down: 'down+r',
      'down+r': 'down+r',
      'back@h1 0': 'back@h1 0+r',
      'back@h1 0+r': 'back@h1 0+r',
      'back@h1 1+r': 'back@h1 1+r',
      'back@h1 2+r': 'back@h1 2+r',
    },
  ],
];

describe('the watch state of a folder', () => {
  for (const [event, apply, expected] of columns) {
    it(`${event}: every state`, () => {
      const got = Object.fromEntries(
        Object.entries(STATES).map(([name, state]) => [name, apply(state)]),
      );
      expect(got).toEqual(expected);
    });
  }

  it('the state a folder starts in: a remembered name starts inside the episode its report opened', () => {
    expect({
      events: show(startingWatch(true, false)),
      'events, a name its parent remembers': show(startingWatch(true, true)),
      polling: show(startingWatch(false, false)),
    }).toEqual({
      events: 'none',
      // Its watch cannot be opened: silent (the name's report stands for it). It opens and
      // holds: one resume.
      'events, a name its parent remembers': 'down',
      polling: 'polled',
    });
    let watch = startingWatch(true, true);
    const failed = watchFailed(watch);
    expect(failed.report).toBeNull();
    watch = watchOpened(failed.watch, h1);
    expect(step(aliveTick(watch, SETTLE))).toBe('back@h1 1+r !resume');
  });

  it('one episode, end to end: one report each way, however often the watch breaks', () => {
    const reports: string[] = [];
    let watch: WatchState = { kind: 'live', handle: h1 };
    const take = (s: WatchStep) => {
      if (s.report) reports.push(s.report);
      watch = s.watch;
    };
    watch = watchBroke(watch); // the break, at once
    take(breakHandled(watch, true)); // its job: the episode opens, reported
    for (let i = 0; i < 5; i++) {
      watch = watchOpened(watch, h2); // a tick opens it again
      take(aliveTick(watch, SETTLE)); // the next tick finds it alive
      watch = watchBroke(watch); // and it breaks again: silent
      take(breakHandled(watch, true));
    }
    watch = watchOpened(watch, h2);
    for (let i = 0; i < SETTLE; i++) take(aliveTick(watch, SETTLE));
    expect(reports).toEqual(['failure', 'resume']);
    expect(show(watch)).toBe('live@h2');
  });
});

describe('the listing state of a folder', () => {
  const LISTINGS: ListingState[] = ['unlisted', 'unlistedFailed', 'current', 'stale'];
  const table = (apply: (l: ListingState) => unknown) =>
    Object.fromEntries(LISTINGS.map((l) => [l, apply(l)]));

  it('a listing confirmed: current, whatever came before', () => {
    expect(table(listingConfirmed)).toEqual({
      unlisted: 'current',
      unlistedFailed: 'current',
      current: 'current',
      stale: 'current',
    });
  });

  it('a listing failed: reported when the failure begins, silent while it lasts', () => {
    expect(table(listingFailed)).toEqual({
      unlisted: { listing: 'unlistedFailed', report: true },
      unlistedFailed: { listing: 'unlistedFailed', report: false },
      current: { listing: 'stale', report: true },
      stale: { listing: 'stale', report: false },
    });
  });

  it('the vault folder found replaced: the folder there now was never listed', () => {
    expect(table(vaultFolderReplaced)).toEqual({
      unlisted: 'unlisted',
      unlistedFailed: 'unlistedFailed',
      current: 'unlisted',
      stale: 'unlistedFailed',
    });
  });

  it('what each state means for the retry and the count, and for a relist', () => {
    expect(table((l) => ({ unconfirmed: unconfirmed(l), listedOnce: listedOnce(l) }))).toEqual({
      unlisted: { unconfirmed: false, listedOnce: false },
      unlistedFailed: { unconfirmed: true, listedOnce: false },
      current: { unconfirmed: false, listedOnce: true },
      stale: { unconfirmed: true, listedOnce: true },
    });
  });
});
