import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import posix from 'node:path/posix';
import win32 from 'node:path/win32';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  bundledRipgrepCandidates,
  bundledRipgrepWarning,
  isUsablePathEntry,
  locateRipgrep,
  pathRipgrepWarning,
  resolveOnPath,
} from '../../src/storage/ripgrep-locate.ts';

const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
const ok = async () => 'ripgrep 16.0.0 (rev 0000000000)\n';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'rg-locate-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function put(dir: string, name: string, content = 'x', mode = 0o755): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.writeFile(file, content, { mode });
  await fs.chmod(file, mode);
  return file;
}

describe('bundledRipgrepCandidates', () => {
  it('names one folder per platform and architecture', () => {
    expect(bundledRipgrepCandidates('V', 'win32', 'x64')).toEqual([
      win32.join('V', 'win32-x64', 'rg.exe'),
    ]);
    expect(bundledRipgrepCandidates('V', 'darwin', 'arm64')).toEqual([
      posix.join('V', 'darwin-arm64', 'rg'),
    ]);
    expect(bundledRipgrepCandidates('V', 'linux', 'x64')).toEqual([
      posix.join('V', 'linux-x64', 'rg'),
    ]);
  });

  it('falls back to the x64 binary on Windows on ARM', () => {
    expect(bundledRipgrepCandidates('V', 'win32', 'arm64')).toEqual([
      win32.join('V', 'win32-arm64', 'rg.exe'),
      win32.join('V', 'win32-x64', 'rg.exe'),
    ]);
  });
});

describe('resolveOnPath', () => {
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';

  it('returns the absolute path of the first PATH entry that holds the command', async () => {
    const a = path.join(root, 'a');
    const b = path.join(root, 'b');
    const c = path.join(root, 'c');
    await fs.mkdir(a);
    const fileB = await put(b, exe);
    await put(c, exe);
    const env = { [pathKey]: [a, b, c].join(path.delimiter) };
    expect(await resolveOnPath('rg', env, process.platform)).toBe(fileB);
  });

  it('skips empty and relative entries even when they hold the command', async () => {
    const cwd = process.cwd();
    const rel = await fs.mkdtemp(path.join(cwd, 'rg-rel-'));
    try {
      await put(rel, exe);
      const name = path.basename(rel);
      const env = { [pathKey]: ['', '.', name, 'bin'].join(path.delimiter) };
      expect(await resolveOnPath('rg', env, process.platform)).toBeNull();
    } finally {
      await fs.rm(rel, { recursive: true, force: true });
    }
  });

  it('returns null when no entry holds it', async () => {
    const env = { [pathKey]: root };
    expect(await resolveOnPath('rg', env, process.platform)).toBeNull();
    expect(await resolveOnPath('rg', {}, process.platform)).toBeNull();
  });

  // `platform: 'win32'` is held fixed, so these mean the same on every machine.
  describe('isUsablePathEntry on Windows: only fully qualified entries', () => {
    it('accepts a drive letter with either separator, and a UNC root', () => {
      expect(isUsablePathEntry('C:\\Tools', 'win32')).toBe(true);
      expect(isUsablePathEntry('d:/tools', 'win32')).toBe(true);
      expect(isUsablePathEntry('\\\\server\\share\\bin', 'win32')).toBe(true);
    });

    it('skips a rooted entry without a drive, a drive-relative one, and a relative one', () => {
      expect(isUsablePathEntry('\\tools', 'win32')).toBe(false);
      expect(isUsablePathEntry('/tools', 'win32')).toBe(false);
      expect(isUsablePathEntry('C:tools', 'win32')).toBe(false);
      expect(isUsablePathEntry('tools', 'win32')).toBe(false);
      expect(isUsablePathEntry('', 'win32')).toBe(false);
    });

    it('leaves POSIX as it was: any absolute entry', () => {
      expect(isUsablePathEntry('/usr/bin', 'linux')).toBe(true);
      expect(isUsablePathEntry('bin', 'linux')).toBe(false);
    });
  });

  it.runIf(process.platform === 'win32')('strips quotes around a PATH entry', async () => {
    const file = await put(root, 'rg.exe');
    expect(await resolveOnPath('rg', { Path: `"${root}"` }, 'win32')).toBe(file);
  });

  it.runIf(process.platform === 'win32')('reads a Path key spelled in any case', async () => {
    const file = await put(root, 'rg.exe');
    expect(await resolveOnPath('rg', { pAtH: root }, 'win32')).toBe(file);
  });
});

describe('locateRipgrep deadline and results', () => {
  const candidateDir = () => path.join(root, 'vendor', `${process.platform}-${process.arch}`);

  it('one deadline covers every candidate', async () => {
    await put(candidateDir(), exe);
    const onPath = await put(path.join(root, 'bin'), exe);
    const calls: string[] = [];
    const started = Date.now();
    const res = await locateRipgrep({
      vendorDir: path.join(root, 'vendor'),
      env: { PATH: path.dirname(onPath), Path: path.dirname(onPath) },
      timeoutMs: 100,
      probe: (file) => {
        calls.push(file);
        return new Promise<string>(() => {});
      },
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(res).toEqual({ location: null, bundledError: 'timeout' });
    expect(calls).toHaveLength(1);
  });

  // SIGTERM handling is not portable: on Windows the signal terminates the process at once.
  it.skipIf(process.platform === 'win32')(
    'a candidate that ignores SIGTERM cannot hold the probe',
    async () => {
      const file = await put(
        candidateDir(),
        'rg',
        `#!${process.execPath}\nprocess.on('SIGTERM', () => {});\nsetInterval(() => {}, 1000);\n`,
      );
      const started = Date.now();
      const res = await locateRipgrep({
        vendorDir: path.join(root, 'vendor'),
        env: { PATH: '', Path: '' },
        timeoutMs: 300,
      });
      try {
        expect(Date.now() - started).toBeLessThan(2000);
        expect(res.location).toBeNull();
        expect(res.bundledError).toBe('timeout');
      } finally {
        // The fake dies on SIGKILL only; make sure nothing outlives the test.
        const { execFileSync } = await import('node:child_process');
        try {
          execFileSync('pkill', ['-KILL', '-f', file]);
        } catch {
          // already gone
        }
      }
    },
  );

  it('a PATH hit whose probe fails gives no location and no bundledError', async () => {
    const onPath = await put(path.join(root, 'bin'), exe);
    const res = await locateRipgrep({
      env: { PATH: path.dirname(onPath), Path: path.dirname(onPath) },
      probe: async () => {
        throw new Error('x');
      },
    });
    expect(res).toEqual({ location: null, pathError: 'unknown' });
  });

  it('reports pathError (a code, never a path) when an rg on PATH cannot be run', async () => {
    const onPath = await put(path.join(root, 'bin'), exe);
    const res = await locateRipgrep({
      env: { PATH: path.dirname(onPath), Path: path.dirname(onPath) },
      probe: async () => {
        throw Object.assign(new Error(onPath), { code: 'EACCES' });
      },
    });
    expect(res).toEqual({ location: null, pathError: 'EACCES' });
  });

  it('sets no pathError when there is no rg on PATH', async () => {
    const res = await locateRipgrep({ env: { PATH: path.join(root, 'empty') }, probe: ok });
    expect(res).toEqual({ location: null });
  });

  it('sets no pathError when PATH was never tried (bundled timeout)', async () => {
    const vendorDir = path.join(root, 'vendor');
    await put(path.join(vendorDir, `${process.platform}-${process.arch}`), exe);
    const onPath = await put(path.join(root, 'bin'), exe);
    const res = await locateRipgrep({
      vendorDir,
      env: { PATH: path.dirname(onPath), Path: path.dirname(onPath) },
      probe: async () => {
        throw Object.assign(new Error('x'), { killed: true });
      },
    });
    expect(res.bundledError).toBe('timeout');
    expect(res.pathError).toBeUndefined();
  });

  // Two bundled candidates exist only for Windows on ARM, and only there are the candidate names
  // real paths under the temp root; the Windows CI leg runs this. (On a POSIX host the win32 names
  // would be relative backslash names in the working directory.)
  it.runIf(process.platform === 'win32')(
    'a later bundled candidate that works clears the earlier one error',
    async () => {
      const vendorDir = path.join(root, 'vendor');
      const candidates = bundledRipgrepCandidates(vendorDir, 'win32', 'arm64');
      const [first, second] = candidates;
      for (const file of candidates) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, 'x');
      }
      const res = await locateRipgrep({
        vendorDir,
        platform: 'win32',
        arch: 'arm64',
        env: { PATH: '' },
        probe: async (file) => {
          if (file === first) throw Object.assign(new Error('x'), { code: 'EACCES' });
          return ok();
        },
      });
      expect(res.location?.source).toBe('bundled');
      expect(res.location?.path).toBe(second);
      expect(res.bundledError).toBeUndefined();
    },
  );
});

describe('bundledRipgrepWarning', () => {
  it('does not claim PATH is tried after a timeout', () => {
    expect(bundledRipgrepWarning('timeout')).toBe(
      'the bundled ripgrep did not answer in time; regex search uses the built-in engine',
    );
  });
  it('says PATH is tried for any other reason', () => {
    expect(bundledRipgrepWarning('EACCES')).toBe(
      'the bundled ripgrep could not be run; trying PATH, then the built-in engine',
    );
  });
});

describe('pathRipgrepWarning', () => {
  it('says the builtin engine is used', () => {
    expect(pathRipgrepWarning()).toBe(
      'an rg found on PATH could not be run; regex search uses the built-in engine',
    );
  });
});

describe('locateRipgrep', () => {
  const candidateDir = () => path.join(root, 'vendor', `${process.platform}-${process.arch}`);

  it('prefers the bundled binary over PATH', async () => {
    const vendorDir = path.join(root, 'vendor');
    const candidate = await put(candidateDir(), exe);
    const onPath = await put(path.join(root, 'bin'), exe);
    const env = { PATH: path.dirname(onPath), Path: path.dirname(onPath) };
    const res = await locateRipgrep({ vendorDir, env, probe: ok });
    expect(res.location).toEqual({ path: candidate, source: 'bundled', version: '16.0.0' });
    expect(res.bundledError).toBeUndefined();
  });

  it('falls back to PATH and reports the code when the bundled binary cannot run', async () => {
    const vendorDir = path.join(root, 'vendor');
    const candidate = await put(candidateDir(), exe);
    const onPath = await put(path.join(root, 'bin'), exe);
    const env = { PATH: path.dirname(onPath), Path: path.dirname(onPath) };
    const res = await locateRipgrep({
      vendorDir,
      env,
      probe: async (file) => {
        if (file === candidate) throw Object.assign(new Error('x'), { code: 'EACCES' });
        return ok();
      },
    });
    expect(res.location?.source).toBe('path');
    expect(res.location?.path).toBe(onPath);
    expect(res.bundledError).toBe('EACCES');
  });

  async function codeFor(fail: () => Promise<string>): Promise<string | undefined> {
    await put(candidateDir(), exe);
    const res = await locateRipgrep({
      vendorDir: path.join(root, 'vendor'),
      env: { PATH: '', Path: '' },
      probe: fail,
    });
    expect(res.location).toBeNull();
    return res.bundledError;
  }

  it('reports timeout when the probe was killed for taking too long', async () => {
    expect(
      await codeFor(async () => {
        throw Object.assign(new Error('x'), { killed: true, signal: 'SIGTERM' });
      }),
    ).toBe('timeout');
  });

  it('reports exit-2 for a non-zero exit, signal-SIGKILL for a signal, unexpected-output for other text', async () => {
    expect(
      await codeFor(async () => {
        throw Object.assign(new Error('x'), { code: 2 });
      }),
    ).toBe('exit-2');
    expect(
      await codeFor(async () => {
        throw Object.assign(new Error('x'), { signal: 'SIGKILL' });
      }),
    ).toBe('signal-SIGKILL');
    expect(await codeFor(async () => 'hello\n')).toBe('unexpected-output');
    expect(
      await codeFor(async () => {
        throw new Error('x');
      }),
    ).toBe('unknown');
  });

  it('reports nothing when there is no bundled binary for this platform', async () => {
    const vendorDir = path.join(root, 'vendor');
    await fs.mkdir(vendorDir, { recursive: true });
    const res = await locateRipgrep({ vendorDir, env: { PATH: '', Path: '' }, probe: ok });
    expect(res.location).toBeNull();
    expect(res.bundledError).toBeUndefined();
  });

  it('resolves to no location when nothing is found', async () => {
    const res = await locateRipgrep({
      vendorDir: path.join(root, 'vendor'),
      env: { PATH: '', Path: '' },
      probe: ok,
    });
    expect(res).toEqual({ location: null });
  });

  it('restores a lost executable bit', async () => {
    const candidate = await put(candidateDir(), exe, 'x', 0o644);
    const seen: string[] = [];
    await locateRipgrep({
      vendorDir: path.join(root, 'vendor'),
      env: { PATH: '', Path: '' },
      probe: async (file) => {
        seen.push(file);
        return ok();
      },
    });
    expect(seen).toEqual([candidate]);
    if (process.platform !== 'win32') {
      expect((await fs.stat(candidate)).mode & 0o111).not.toBe(0);
    }
  });

  it('survives a file that is not a program, with the real probe', async () => {
    const vendorDir = path.join(root, 'vendor');
    await put(candidateDir(), exe, 'not a program');
    const res = await locateRipgrep({ vendorDir, env: { PATH: '', Path: '' } });
    expect(res.location).toBeNull();
    expect(typeof res.bundledError).toBe('string');
    expect(res.bundledError).not.toBe('');
    expect(res.bundledError).not.toContain(path.sep);
    expect(res.bundledError).not.toContain(vendorDir);
  });
});
