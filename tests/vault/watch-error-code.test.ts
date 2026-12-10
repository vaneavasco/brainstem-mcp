import { describe, expect, it } from 'vitest';
import { WATCH_RESUMED_CODE } from '../../src/storage/folder-watch.ts';
import { watchErrorCode } from '../../src/vault/runtime.ts';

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
