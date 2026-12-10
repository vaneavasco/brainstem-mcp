import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger.ts';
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
      fields: { errorCode: 'WATCH_RESUMED' },
      message: 'vault watcher is watching again; the index reconciles to catch up',
    });
  });

  it('is a warning with the code only for every other code, and never carries the path', () => {
    const err = Object.assign(new Error("ENOSPC: watch '/secret/place'"), { code: 'ENOSPC' });
    const report = watchReportOf(err);
    expect(report).toEqual({
      level: 'warn',
      fields: { errorCode: 'ENOSPC' },
      message: 'vault watcher error; the index reconciles instead',
    });
    expect(JSON.stringify(report)).not.toContain('/secret');
  });
});

describe('the watcher report through the real logger', () => {
  function printed(error: unknown): string {
    let out = '';
    const sink = new Writable({
      write(chunk, _enc, done) {
        out += chunk.toString();
        done();
      },
    });
    const logger = createLogger('info', sink);
    const report = watchReportOf(error);
    logger[report.level](report.fields, report.message);
    return out;
  }

  it('prints the code of a failure at warn, not [REDACTED]', () => {
    const line = printed(
      Object.assign(new Error("ENOSPC: watch '/secret/place'"), { code: 'ENOSPC' }),
    );
    expect(line).toContain('"errorCode":"ENOSPC"');
    expect(line).toContain('"level":40');
    expect(line).toContain('vault watcher error; the index reconciles instead');
    expect(line).not.toContain('[REDACTED]');
    expect(line).not.toContain('/secret');
  });

  it('prints WATCH_RESUMED at info', () => {
    const line = printed(Object.assign(new Error('x'), { code: WATCH_RESUMED_CODE }));
    expect(line).toContain('"errorCode":"WATCH_RESUMED"');
    expect(line).toContain('"level":30');
    expect(line).toContain('vault watcher is watching again');
    expect(line).not.toContain('[REDACTED]');
  });
});
