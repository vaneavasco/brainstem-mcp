import { describe, expect, it } from 'vitest';
import {
  localBaseUrlOf,
  localHostOf,
  localPortOf,
  publishHostOf,
} from '../../src/cli/local-address.ts';

const env = (pairs: Record<string, string>) => new Map(Object.entries(pairs));

describe('local address helpers', () => {
  it.each([
    [{}, '127.0.0.1', '127.0.0.1'],
    [{ BIND_ADDRESS: '' }, '127.0.0.1', '127.0.0.1'],
    [{ BIND_ADDRESS: '   ' }, '127.0.0.1', '127.0.0.1'],
    [{ BIND_ADDRESS: '127.0.0.1' }, '127.0.0.1', '127.0.0.1'],
    [{ BIND_ADDRESS: '0.0.0.0' }, '127.0.0.1', '0.0.0.0'],
    [{ BIND_ADDRESS: '::' }, '[::1]', '::'],
    [{ BIND_ADDRESS: '[::]' }, '[::1]', '::'],
    [{ BIND_ADDRESS: '[::1]' }, '[::1]', '::1'],
    [{ BIND_ADDRESS: '::1' }, '[::1]', '::1'],
    [{ BIND_ADDRESS: ' 192.168.1.20 ' }, '192.168.1.20', '192.168.1.20'],
    [{ BIND_ADDRESS: 'fd00::5' }, '[fd00::5]', 'fd00::5'],
  ])('%j -> host %s, publish %s', (vars, host, publish) => {
    expect(localHostOf(env(vars))).toBe(host);
    expect(publishHostOf(env(vars))).toBe(publish);
  });

  it.each([
    [{}, 3000],
    [{ PORT: '8080' }, 8080],
    [{ PORT: 'abc' }, 3000],
    [{ PORT: '0' }, 3000],
    [{ PORT: '-4' }, 3000],
    [{ PORT: '1.5' }, 3000],
  ])('%j -> port %i', (vars, port) => {
    expect(localPortOf(env(vars))).toBe(port);
  });

  it('builds the base URL', () => {
    expect(localBaseUrlOf(env({ BIND_ADDRESS: '[::1]', PORT: '3456' }))).toBe('http://[::1]:3456');
    expect(localBaseUrlOf(env({}))).toBe('http://127.0.0.1:3000');
  });
});
