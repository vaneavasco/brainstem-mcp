import { describe, expect, it } from 'vitest';
import { REMEDIES, runDoctor, runDoctorChecks } from '../../src/cli/commands/doctor.ts';
import { parseMajor, type SystemProbe } from '../../src/cli/system.ts';
import type { RipgrepProbe } from '../../src/storage/ripgrep-locate.ts';
import { TEST_OWNER_SECRET } from '../helpers/env.ts';

function probe(
  over: Partial<SystemProbe> & { results?: Record<string, { code: number; stdout?: string }> } = {},
): SystemProbe {
  const results = over.results ?? {};
  return {
    nodeVersion: () => '24.13.1',
    platform: 'linux',
    portFree: async () => true,
    exec: async (cmd, args) => {
      const key = [cmd, ...args].join(' ');
      const r = results[key] ?? { code: 0, stdout: `${key} ok` };
      return { code: r.code, stdout: r.stdout ?? '', stderr: '' };
    },
    ...over,
  };
}
const noRipgrep = async () => ({ location: null });
const goodEnv = () =>
  new Map([
    ['OWNER_SECRET', TEST_OWNER_SECRET],
    ['VAULT_PATH', '/home/u/Vault'],
    ['TUNNEL_MODE', 'quick'],
    ['PUBLIC_URL_FILE', '/vault/_brainstem/public-url'],
    ['PORT', '3000'],
  ]);
const vaultCtx = {
  home: '/home/u',
  repoDir: '/proj',
  platform: 'linux' as const,
  stat: async () => ({ isDirectory: () => true }),
  probeWrite: async () => true,
};

describe('parseMajor', () => {
  it('parses major versions', () => {
    expect(parseMajor('24.13.1')).toBe(24);
    expect(parseMajor('v22.0.0')).toBe(22);
    expect(parseMajor('nope')).toBe(0);
  });
});

describe('runDoctorChecks', () => {
  it('passes on a healthy machine with a valid .env', async () => {
    // All ten checks only appear when docker is present — the daemon and
    // compose checks cascade off it (see the docker-missing test below).
    const checks = await runDoctorChecks({
      probe: probe(),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
    });
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(checks.map((c) => c.name)).toEqual([
      'node',
      'ripgrep',
      'docker',
      'docker-daemon',
      'compose',
      'env',
      'owner-secret',
      'vault-path',
      'tunnel-mode',
      'port',
    ]);
  });
  it('flags an old Node with the platform remedy', async () => {
    const checks = await runDoctorChecks({
      probe: probe({ nodeVersion: () => '20.1.0', platform: 'darwin' }),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
    });
    const node = checks.find((c) => c.name === 'node');
    expect(node?.ok).toBe(false);
    expect(node?.remedy).toBe(REMEDIES.node.darwin);
  });
  it('distinguishes docker missing from docker not running', async () => {
    const missing = await runDoctorChecks({
      probe: probe({ results: { 'docker --version': { code: 127 } } }),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
    });
    expect(missing.find((c) => c.name === 'docker')?.ok).toBe(false);
    // `docker info` and `docker compose version` can only fail the same way for
    // the same reason once the binary is missing; three ✗ lines with the same
    // remedy read like three problems. Skip them and let the docker check speak.
    expect(missing.map((c) => c.name)).toEqual([
      'node',
      'ripgrep',
      'docker',
      'env',
      'owner-secret',
      'vault-path',
      'tunnel-mode',
      'port',
    ]);
    const missingPrereqs = await runDoctorChecks({
      probe: probe({ results: { 'docker --version': { code: 127 } } }),
      env: null,
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
      prerequisitesOnly: true,
    });
    expect(missingPrereqs.map((c) => c.name)).toEqual(['node', 'ripgrep', 'docker']);
    const stopped = await runDoctorChecks({
      probe: probe({ results: { 'docker info': { code: 1 } } }),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
    });
    expect(stopped.find((c) => c.name === 'docker')?.ok).toBe(true);
    expect(stopped.find((c) => c.name === 'docker-daemon')?.remedy).toMatch(
      /systemctl start docker/,
    );
  });
  it('reports a missing .env with the setup remedy and skips env-derived checks', async () => {
    const checks = await runDoctorChecks({
      probe: probe(),
      env: null,
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
    });
    expect(checks.find((c) => c.name === 'env')).toMatchObject({
      ok: false,
      remedy: './brainstem setup',
    });
    expect(checks.some((c) => c.name === 'owner-secret')).toBe(false);
  });
  it('validates the secret, vault path and tunnel-mode consistency without printing secrets', async () => {
    const env = goodEnv();
    env.set('OWNER_SECRET', 'short');
    env.set('TUNNEL_MODE', 'cloudflare');
    env.set('TUNNEL_TOKEN', 'tok-VALUE');
    const lines: string[] = [];
    const code = await runDoctor({
      probe: probe(),
      env,
      vaultCtx,
      print: (l) => lines.push(l),
      locateRipgrep: noRipgrep,
    });
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/OWNER_SECRET/);
    expect(lines.join('\n')).not.toContain('short');
    expect(lines.join('\n')).toMatch(/PUBLIC_URL/);
    expect(lines.join('\n')).not.toContain('tok-VALUE');
  });
  it('treats a port used by our own app as fine', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ status: 'ok', name: 'brainstem-mcp' }), { status: 200 });
    const checks = await runDoctorChecks({
      probe: probe({ portFree: async () => false }),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
      fetchImpl,
    });
    expect(checks.find((c) => c.name === 'port')).toMatchObject({ ok: true });
  });
  it('probes its own port on 127.0.0.1, where the port is published', async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ status: 'ok', name: 'brainstem-mcp' }), { status: 200 });
    };
    await runDoctorChecks({
      probe: probe({ portFree: async () => false }),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
      fetchImpl,
    });
    expect(urls).toEqual(['http://127.0.0.1:3000/health']);
  });
  it.each([
    ['[::1]', '::1', 'http://[::1]:3000/health'],
    ['192.168.1.20', '192.168.1.20', 'http://192.168.1.20:3000/health'],
  ])('with BIND_ADDRESS=%s binds and probes on that address', async (bind, host, url) => {
    const urls: string[] = [];
    const hosts: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ status: 'ok', name: 'brainstem-mcp' }), { status: 200 });
    };
    const env = goodEnv();
    env.set('BIND_ADDRESS', bind);
    await runDoctorChecks({
      probe: probe({
        portFree: async (_port, h) => {
          hosts.push(h);
          return false;
        },
      }),
      env,
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
      fetchImpl,
    });
    expect(urls).toEqual([url]);
    expect(hosts).toEqual([host]);
  });
  it('prerequisitesOnly returns exactly the four machine checks, even with no .env', async () => {
    const checks = await runDoctorChecks({
      probe: probe(),
      env: null,
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
      prerequisitesOnly: true,
    });
    expect(checks.map((c) => c.name)).toEqual([
      'node',
      'ripgrep',
      'docker',
      'docker-daemon',
      'compose',
    ]);
  });

  it('the ripgrep check is informational: absent never fails doctor, but names the install remedy', async () => {
    const checks = await runDoctorChecks({
      probe: probe(),
      env: goodEnv(),
      vaultCtx,
      print() {},
      locateRipgrep: noRipgrep,
    });
    const ripgrep = checks.find((c) => c.name === 'ripgrep');
    expect(ripgrep?.ok).toBe(true);
    expect(ripgrep?.detail).toBe(
      'ripgrep not found — recommended for faster, full-syntax regex search',
    );
    expect(ripgrep?.remedy).toBeTruthy();
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it('names a vendored ripgrep, a PATH one, and a vendored one that cannot run', async () => {
    const detail = async (locate: () => Promise<RipgrepProbe>) => {
      const checks = await runDoctorChecks({
        probe: probe(),
        env: goodEnv(),
        vaultCtx,
        print() {},
        locateRipgrep: locate,
      });
      return checks.find((c) => c.name === 'ripgrep');
    };
    const bundled = await detail(async () => ({
      location: { path: 'x', source: 'bundled', version: '16.0.0' },
    }));
    expect(bundled?.detail).toBe(
      'ripgrep 16.0.0 found in vendor/ (used by the local stdio server; regex search uses the full syntax)',
    );
    expect(bundled?.remedy).toBeUndefined();
    const onPath = await detail(async () => ({
      location: { path: 'x', source: 'path', version: '14.1.0' },
    }));
    expect(onPath?.detail).toBe('ripgrep 14.1.0 found on PATH (regex search uses the full syntax)');
    const broken = await detail(async () => ({ location: null, bundledError: 'EACCES' }));
    expect(broken?.ok).toBe(true);
    expect(broken?.detail).toBe(
      'ripgrep not found — recommended for faster, full-syntax regex search — the one in vendor/ could not be run (EACCES)',
    );
    expect(broken?.remedy).toBeTruthy();
  });

  describe('the ripgrep check and the source checkout fetch', () => {
    const detailOf = async (fetchState: { failedAt: Date | null; disabled: boolean }) => {
      const checks = await runDoctorChecks({
        probe: probe(),
        env: goodEnv(),
        vaultCtx,
        print() {},
        locateRipgrep: noRipgrep,
        ripgrepFetch: async () => fetchState,
      });
      const c = checks.find((x) => x.name === 'ripgrep');
      expect(c?.ok).toBe(true);
      return c;
    };

    it('none found: says the next ./brainstem stdio fetches it, how to do it by hand and how to switch it off', async () => {
      const c = await detailOf({ failedAt: null, disabled: false });
      expect(c?.detail).toContain('the next ./brainstem stdio fetches it');
      expect(c?.remedy).toContain('npm run vendor:ripgrep -- --host');
      expect(c?.remedy).toContain('BRAINSTEM_NO_RIPGREP_FETCH=1');
    });

    it('the last attempt failed: says when', async () => {
      const c = await detailOf({
        failedAt: new Date(Date.UTC(2026, 11, 15, 9, 30)),
        disabled: false,
      });
      expect(c?.detail).toContain('the last fetch failed on 2026-12-15 09:30 UTC');
      expect(c?.detail).toContain('tries again after 24 hours');
      expect(c?.remedy).toContain('npm run vendor:ripgrep -- --host');
    });

    it('the fetch is switched off: says so, and names the by-hand way', async () => {
      const c = await detailOf({ failedAt: null, disabled: true });
      expect(c?.detail).toContain('BRAINSTEM_NO_RIPGREP_FETCH=1');
      expect(c?.detail).not.toContain('fetches it');
      expect(c?.remedy).toContain('npm run vendor:ripgrep -- --host');
    });

    it('a ripgrep that is found says nothing about a fetch', async () => {
      const checks = await runDoctorChecks({
        probe: probe(),
        env: goodEnv(),
        vaultCtx,
        print() {},
        locateRipgrep: async () => ({
          location: { path: 'x', source: 'bundled', version: '16.0.0' },
        }),
        ripgrepFetch: async () => ({ failedAt: null, disabled: false }),
      });
      expect(checks.find((x) => x.name === 'ripgrep')?.detail).not.toContain('fetch');
    });
  });

  describe('the ripgrep check, row by row', () => {
    const check = async (result: RipgrepProbe) => {
      const checks = await runDoctorChecks({
        probe: probe(),
        env: goodEnv(),
        vaultCtx,
        print() {},
        locateRipgrep: async () => result,
      });
      const c = checks.find((x) => x.name === 'ripgrep');
      expect(c?.ok).toBe(true);
      return c;
    };
    const onPath = { path: 'x', source: 'path' as const, version: '14.1.0' };
    const notFound = 'ripgrep not found — recommended for faster, full-syntax regex search';

    it('bundled: unchanged, no remedy', async () => {
      const c = await check({ location: { path: 'x', source: 'bundled', version: '16.0.0' } });
      expect(c?.detail).toBe(
        'ripgrep 16.0.0 found in vendor/ (used by the local stdio server; regex search uses the full syntax)',
      );
      expect(c?.remedy).toBeUndefined();
    });
    it('on PATH, nothing wrong with vendor/: unchanged, no remedy', async () => {
      const c = await check({ location: onPath });
      expect(c?.detail).toBe('ripgrep 14.1.0 found on PATH (regex search uses the full syntax)');
      expect(c?.remedy).toBeUndefined();
    });
    it('on PATH after vendor/ could not be run: says so, no remedy', async () => {
      const c = await check({ location: onPath, bundledError: 'EACCES' });
      expect(c?.detail).toBe(
        'ripgrep 14.1.0 found on PATH (regex search uses the full syntax) — the one in vendor/ could not be run (EACCES)',
      );
      expect(c?.remedy).toBeUndefined();
    });
    it('an rg on PATH that could not be run: not "not found"', async () => {
      const c = await check({ location: null, pathError: 'EACCES' });
      expect(c?.detail).toBe(
        'an rg on PATH could not be run (EACCES) — regex search uses the built-in engine',
      );
      expect(c?.remedy).toContain('ripgrep');
    });
    it('both an rg on PATH and the one in vendor/ could not be run', async () => {
      const c = await check({ location: null, pathError: 'EACCES', bundledError: 'ENOEXEC' });
      expect(c?.detail).toBe(
        'an rg on PATH could not be run (EACCES) — regex search uses the built-in engine; the one in vendor/ could not be run either (ENOEXEC)',
      );
      expect(c?.remedy).toContain('ripgrep');
    });
    it('vendor/ timed out, PATH not tried', async () => {
      const c = await check({ location: null, bundledError: 'timeout' });
      expect(c?.detail).toBe(
        'the ripgrep in vendor/ did not answer in time, so PATH was not tried — regex search uses the built-in engine',
      );
      expect(c?.remedy).toBe('Fetch it again with `npm run vendor:ripgrep -- --host`.');
    });
    it('vendor/ failed another way, nothing on PATH: unchanged, with the install remedy', async () => {
      const c = await check({ location: null, bundledError: 'EACCES' });
      expect(c?.detail).toBe(`${notFound} — the one in vendor/ could not be run (EACCES)`);
      expect(c?.remedy).toContain('ripgrep');
    });
    it('nothing at all: unchanged, with the install remedy', async () => {
      const c = await check({ location: null });
      expect(c?.detail).toBe(notFound);
      expect(c?.remedy).toContain('ripgrep');
    });
  });
});
