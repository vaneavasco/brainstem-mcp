import { describe, expect, it } from 'vitest';
import { watchErrorCode } from '../../src/vault/runtime.ts';

describe('watchErrorCode', () => {
  it('returns the code of an error that has a string code', () => {
    expect(watchErrorCode(Object.assign(new Error('no space'), { code: 'ENOSPC' }))).toBe('ENOSPC');
  });

  it('returns unknown for a numeric code, a missing code, a non-object and null', () => {
    expect(watchErrorCode({ code: 28 })).toBe('unknown');
    expect(watchErrorCode(new Error('plain'))).toBe('unknown');
    expect(watchErrorCode('ENOSPC')).toBe('unknown');
    expect(watchErrorCode(undefined)).toBe('unknown');
    expect(watchErrorCode(null)).toBe('unknown');
  });
});
