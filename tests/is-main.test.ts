import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMainModule } from '../src/is-main.ts';

const real = path.resolve(path.sep, 'real', 'app', 'main.js');
const linked = path.resolve(path.sep, 'link', 'app', 'main.js');
const realUrl = pathToFileURL(real).href;

describe('isMainModule', () => {
  it('is true when argv[1] spells the module exactly', () => {
    const noRealpath = () => {
      throw new Error('not needed');
    };
    expect(isMainModule(realUrl, real, noRealpath)).toBe(true);
  });

  it('is true when argv[1] goes through a symlink to the module', () => {
    expect(isMainModule(realUrl, linked, (p) => (p === linked ? real : p))).toBe(true);
  });

  it('is false for a different file', () => {
    const other = path.resolve(path.sep, 'real', 'app', 'other.js');
    expect(isMainModule(realUrl, other, (p) => p)).toBe(false);
  });

  it('is false when argv[1] is undefined', () => {
    expect(isMainModule(realUrl, undefined, (p) => p)).toBe(false);
  });

  it('is false, not an exception, when the path cannot be resolved', () => {
    expect(
      isMainModule(realUrl, linked, () => {
        throw new Error('ENOENT');
      }),
    ).toBe(false);
  });
});
