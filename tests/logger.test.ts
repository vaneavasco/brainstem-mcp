import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.ts';

function collect(): { stream: Writable; lines: () => string[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  return { stream, lines: () => chunks.join('').trim().split('\n') };
}

describe('createLogger', () => {
  it('emits JSON lines at or above the configured level', () => {
    const sink = collect();
    const log = createLogger('info', sink.stream);
    log.debug('hidden');
    log.info({ requestId: 'r1' }, 'visible');
    const entries = sink.lines().map((l) => JSON.parse(l));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 30, msg: 'visible', requestId: 'r1' });
  });

  it('redacts tokens, secrets and authorization headers anywhere in the payload', () => {
    const sink = collect();
    const log = createLogger('info', sink.stream);
    log.info(
      {
        token: 'tok-secret',
        access_token: 'acc-secret',
        refresh_token: 'ref-secret',
        req: { headers: { authorization: 'Bearer abc123' } },
        nested: { refresh_token: 'deep-secret', client_secret: 'cs-secret' },
      },
      'auth event',
    );
    const raw = sink.lines().join('\n');
    for (const secret of [
      'tok-secret',
      'acc-secret',
      'ref-secret',
      'abc123',
      'deep-secret',
      'cs-secret',
    ]) {
      expect(raw).not.toContain(secret);
    }
    expect(raw).toContain('[REDACTED]');
  });

  it('redacts a top-level code and a nested code (the OAuth authorization code)', () => {
    const sink = collect();
    const log = createLogger('info', sink.stream);
    log.info({ code: 'top-secret-x', body: { code: 'nested-secret-x' } }, 'oauth');
    const raw = sink.lines().join('\n');
    expect(raw).not.toContain('top-secret-x');
    expect(raw).not.toContain('nested-secret-x');
    expect(raw).toContain('[REDACTED]');
  });
});

describe('createLogger: an error in { err }', () => {
  const logged = (error: Error): { raw: string; entry: { err: Record<string, unknown> } } => {
    const sink = collect();
    createLogger('info', sink.stream).error({ err: error }, 'failed');
    const raw = sink.lines().join('\n');
    return { raw, entry: JSON.parse(raw) };
  };

  it('carries an identifier-shaped code as errorCode, while err.code stays redacted', () => {
    const { entry } = logged(Object.assign(new Error('no space left'), { code: 'ENOSPC' }));
    expect(entry.err.errorCode).toBe('ENOSPC');
    expect(entry.err.code).toBe('[REDACTED]');
    expect(entry.err).toMatchObject({ type: 'Error', message: 'no space left' });
    expect(typeof entry.err.stack).toBe('string');
  });

  it.each([['ERR_INVALID_URL'], ['UND_ERR_SOCKET'], ['WATCH_RESUMED'], ['CONFLICT']])(
    'accepts %s',
    (code) => {
      expect(logged(Object.assign(new Error('x'), { code })).entry.err.errorCode).toBe(code);
    },
  );

  it.each([
    ['a base64url string of 43 characters', Buffer.alloc(32, 7).toString('base64url')],
    ['a lower-case word', 'enospc'],
    ['mixed case', 'Enospc'],
    ['text with a dash', 'ERR-INVALID'],
    ['text with a dot', 'ERR.INVALID'],
    ['more than 40 characters', `E${'A'.repeat(40)}`],
    ['a number', 987654],
  ])('adds no errorCode for %s, and the value appears nowhere', (_what, code) => {
    const { raw, entry } = logged(Object.assign(new Error('x'), { code }));
    expect('errorCode' in entry.err).toBe(false);
    expect(raw).not.toContain(String(code));
  });

  it('does not throw, and adds no errorCode, when the error has a throwing own code getter', () => {
    const error = new Error('getter error');
    Object.defineProperty(error, 'code', {
      get() {
        throw new Error('boom');
      },
      enumerable: false,
    });
    const sink = collect();
    expect(() => createLogger('info', sink.stream).error({ err: error }, 'failed')).not.toThrow();
    const entry = JSON.parse(sink.lines().join('\n')) as { err: Record<string, unknown> };
    expect(entry.err).toMatchObject({ type: 'Error', message: 'getter error' });
    expect('errorCode' in entry.err).toBe(false);
  });

  it('does not throw, and adds no errorCode, when the error class has a throwing code getter', () => {
    class Odd extends Error {
      get code(): string {
        throw new Error('boom');
      }
    }
    const sink = collect();
    expect(() =>
      createLogger('info', sink.stream).error({ err: new Odd('class getter') }, 'failed'),
    ).not.toThrow();
    const entry = JSON.parse(sink.lines().join('\n')) as { err: Record<string, unknown> };
    expect(entry.err).toMatchObject({ message: 'class getter' });
    expect('errorCode' in entry.err).toBe(false);
  });

  it('is as before for an error without a code', () => {
    const { entry } = logged(new Error('plain'));
    expect(Object.keys(entry.err).sort()).toEqual(['message', 'stack', 'type']);
  });
});
