import { describe, expect, it } from 'vitest';
import { WATCH_RESUMED_CODE } from '../../src/storage/folder-watch.ts';
import { watchErrorCode, watchReportOf } from '../../src/vault/runtime.ts';

describe('watchErrorCode', () => {
  it('returns the code of an error that has a string code', () => {
    expect(watchErrorCode(Object.assign(new Error('no space'), { code: 'ENOSPC' }))).toBe('ENOSPC');
  });

  it("returns the watcher's own code for its 'watching again' report", () => {
    expect(WATCH_RESUMED_CODE).toBe('WATCH_RESUMED');
    const resumed = Object.assign(new Error('watching again'), { code: WATCH_RESUMED_CODE });
    expect(watchErrorCode(resumed)).toBe('WATCH_RESUMED');
  });

  it('returns unknown for a numeric code, a missing code, a non-object and null', () => {
    expect(watchErrorCode({ code: 28 })).toBe('unknown');
    expect(watchErrorCode(new Error('plain'))).toBe('unknown');
    expect(watchErrorCode('ENOSPC')).toBe('unknown');
    expect(watchErrorCode(undefined)).toBe('unknown');
    expect(watchErrorCode(null)).toBe('unknown');
  });
});

describe('watchReportOf (the log line for a watcher report)', () => {
  it('says the watcher is watching again, at info, for WATCH_RESUMED', () => {
    const resumed = Object.assign(new Error('x'), { code: WATCH_RESUMED_CODE });
    expect(watchReportOf(resumed)).toEqual({
      level: 'info',
      fields: { code: 'WATCH_RESUMED' },
      message: 'vault watcher is watching again; the index reconciles to catch up',
    });
  });

  it('is a warning with the code only for every other code, and never carries the path', () => {
    const err = Object.assign(new Error("ENOSPC: watch '/secret/place'"), { code: 'ENOSPC' });
    const report = watchReportOf(err);
    expect(report).toEqual({
      level: 'warn',
      fields: { code: 'ENOSPC' },
      message: 'vault watcher error; the index reconciles instead',
    });
    expect(JSON.stringify(report)).not.toContain('/secret');
  });
});
