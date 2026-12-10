import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { embeddedPackagesIn, packageRootOf } from '../../scripts/bundle-build.ts';
import {
  collectThirdPartyLicenses,
  missingExpectedPackages,
  renderThirdPartyLicenses,
} from '../../scripts/bundle-licenses.ts';
import { embeddedLicenseDirs } from '../../scripts/bundle-pack.ts';
import { RIPGREP_PCRE2_VERSION } from '../../scripts/ripgrep-vendor.ts';
import { TEST_RIPGREP } from '../helpers/ripgrep.ts';

describe('packageRootOf', () => {
  it('returns the package folder of a plain package', () => {
    expect(packageRootOf('node_modules/alpha/lib/x.js')).toBe('node_modules/alpha');
  });
  it('keeps the scope of a scoped package', () => {
    expect(packageRootOf('node_modules/@scope/beta/dist/y.js')).toBe('node_modules/@scope/beta');
  });
  it('uses the last node_modules for a nested package', () => {
    expect(packageRootOf('node_modules/a/node_modules/b/x.js')).toBe(
      'node_modules/a/node_modules/b',
    );
    expect(packageRootOf('../x/node_modules/a/node_modules/@s/b/x.js')).toBe(
      '../x/node_modules/a/node_modules/@s/b',
    );
  });
  it('is null for a file outside node_modules', () => {
    expect(packageRootOf('src/x.ts')).toBeNull();
  });
});

describe('collectThirdPartyLicenses', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bundle-licenses-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function pkg(
    rel: string,
    json: Record<string, unknown>,
    files: Record<string, string> = {},
  ): Promise<string> {
    const root = path.join(dir, rel);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'package.json'), JSON.stringify(json));
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(root, name), text);
    return root;
  }

  it('orders packages by code unit, not by the machine locale', async () => {
    // A locale collation puts "alpha" before "Beta" and "2.0.0" before "10.0.0"; code units put
    // "@" (0x40) first, then upper case (0x41-0x5a), then lower case, and "10" before "2".
    const dirs = [
      await pkg('a', { name: 'alpha', version: '1.0.0', license: 'MIT' }),
      await pkg('b', { name: 'Beta', version: '1.0.0', license: 'MIT' }),
      await pkg('c', { name: '@scope/gamma', version: '1.0.0', license: 'MIT' }),
      await pkg('d', { name: 'alpha', version: '10.0.0', license: 'MIT' }),
      await pkg('e', { name: 'alpha', version: '2.0.0', license: 'MIT' }),
    ];
    const found = await collectThirdPartyLicenses(dirs);
    expect(found.map((p) => `${p.name}@${p.version}`)).toEqual([
      '@scope/gamma@1.0.0',
      'Beta@1.0.0',
      'alpha@1.0.0',
      'alpha@10.0.0',
      'alpha@2.0.0',
    ]);
  });

  it('collects licence and notice files verbatim, with LF line ends, and only those', async () => {
    const root = await pkg(
      'alpha',
      {
        name: 'alpha',
        version: '1.2.3',
        license: 'MIT',
        repository: { url: 'git+https://example.test/alpha.git' },
      },
      {
        LICENSE: 'Line one\r\nLine two\r\n',
        'LICENCE.md': 'no trailing newline',
        COPYING: 'copying\n',
        NOTICE: 'notice\n',
        'LICENSE-MIT': 'mit\n',
        'README.md': 'readme\n',
        'license-checker.js': 'x\n',
      },
    );
    const [p] = await collectThirdPartyLicenses([root]);
    expect(p?.files.map((f) => f.name)).toEqual([
      'COPYING',
      'LICENCE.md',
      'LICENSE',
      'LICENSE-MIT',
      'NOTICE',
    ]);
    const text = (n: string) => p?.files.find((f) => f.name === n)?.text;
    expect(text('LICENSE')).toBe('Line one\nLine two\n');
    expect(text('LICENCE.md')).toBe('no trailing newline\n');
    expect(p?.license).toBe('MIT');
    expect(p?.name).toBe('alpha');
    expect(p?.version).toBe('1.2.3');
    expect(p?.source).toBe('https://example.test/alpha');
  });

  it('accepts the legacy licence forms', async () => {
    const a = await pkg(
      'a',
      { name: 'a', version: '1.0.0', licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] },
      { LICENSE: 'x' },
    );
    const b = await pkg(
      'b',
      { name: 'b', version: '1.0.0', license: { type: 'ISC' } },
      { LICENSE: 'x' },
    );
    const out = await collectThirdPartyLicenses([a, b]);
    expect(out.map((p) => p.license)).toEqual(['MIT OR Apache-2.0', 'ISC']);
  });

  it('throws, naming the package, when there is neither a file nor a licence field', async () => {
    const root = await pkg('bare', { name: 'bare-pkg', version: '0.1.0' });
    await expect(collectThirdPartyLicenses([root])).rejects.toThrow(/bare-pkg/);
  });

  it('lists a package with a licence field but no file, with the explanatory line', async () => {
    const root = await pkg('nofile', { name: 'nofile', version: '2.0.0', license: 'ISC' });
    const [p] = await collectThirdPartyLicenses([root]);
    expect(p?.files).toEqual([]);
    const text = renderThirdPartyLicenses(p ? [p] : [], {
      version: '1',
      pcre2Version: '2',
      pcre2LicenceText: 'T\n',
    });
    expect(text).toContain('nofile@2.0.0\nLicense: ISC\n');
    expect(text).toContain('(this package ships no licence file; see its source for the text)');
  });

  it('turns npm repository shorthands and git URLs into https addresses', async () => {
    const forms: [unknown, string | null][] = [
      ['user/repo', 'https://github.com/user/repo'],
      ['github:user/repo', 'https://github.com/user/repo'],
      [{ url: 'git+https://github.com/user/repo.git' }, 'https://github.com/user/repo'],
      [{ url: 'git://github.com/user/repo.git' }, 'https://github.com/user/repo'],
      [{ url: 'git+ssh://git@github.com/user/repo.git' }, 'https://github.com/user/repo'],
      [{ url: 'ssh://git@github.com/user/repo.git' }, 'https://github.com/user/repo'],
      ['https://example.test/x/y', 'https://example.test/x/y'],
      ['gitlab:user/repo', 'gitlab:user/repo'],
    ];
    for (const [i, [repository, expected]] of forms.entries()) {
      const root = await pkg(`r${i}`, {
        name: `r${i}`,
        version: '1.0.0',
        license: 'MIT',
        repository,
      });
      const [p] = await collectThirdPartyLicenses([root]);
      expect(p?.source, JSON.stringify(repository)).toBe(expected);
    }
  });

  it('sorts by name then version and keeps one entry per name@version', async () => {
    const z = await pkg('z', { name: 'z', version: '1.0.0', license: 'MIT' }, { LICENSE: 'z' });
    const b2 = await pkg('b2', { name: 'b', version: '2.0.0', license: 'MIT' }, { LICENSE: 'b2' });
    const b1 = await pkg('b1', { name: 'b', version: '1.0.0', license: 'MIT' }, { LICENSE: 'b1' });
    const b1again = await pkg(
      'deep/b1',
      { name: 'b', version: '1.0.0', license: 'MIT' },
      { LICENSE: 'b1' },
    );
    const out = await collectThirdPartyLicenses([z, b2, b1, b1again]);
    expect(out.map((p) => `${p.name}@${p.version}`)).toEqual(['b@1.0.0', 'b@2.0.0', 'z@1.0.0']);
  });
});

describe('renderThirdPartyLicenses', () => {
  const rg = { version: '16.0.0', pcre2Version: '10.45', pcre2LicenceText: 'PCRE2 TEXT\n' };
  const pkgs = [
    {
      name: 'alpha',
      version: '1.0.0',
      license: 'MIT',
      source: 'https://example.test/alpha',
      files: [{ name: 'LICENSE', text: 'Alpha licence\n' }],
    },
    { name: 'beta', version: '2.0.0', license: 'ISC', source: null, files: [] },
  ];

  it('is deterministic', () => {
    expect(renderThirdPartyLicenses(pkgs, rg)).toBe(renderThirdPartyLicenses(pkgs, rg));
  });

  it('lists packages, omits a null source line, and ends with the ripgrep and PCRE2 section', () => {
    const text = renderThirdPartyLicenses(pkgs, rg);
    expect(text.startsWith('THIRD-PARTY LICENSES\n')).toBe(true);
    expect(text).toContain('alpha@1.0.0\nLicense: MIT\nSource: https://example.test/alpha\n');
    expect(text).toContain('[LICENSE]\n\nAlpha licence\n');
    expect(text).toContain('beta@2.0.0\nLicense: ISC\n-');
    expect(text).toContain('ripgrep 16.0.0 (vendor/ripgrep/)');
    expect(text).toContain('PCRE2 10.45');
    expect(text).toContain(
      'They statically include PCRE2 10.45, whose licence follows. They also\n' +
        'contain other components compiled in by the ripgrep project - Rust crates\n' +
        "(listed in ripgrep's Cargo.lock at the 16.0.0 tag), the Rust standard\n" +
        'library and, in the Linux build, the musl C library - under their own\n' +
        'licences, which are not reproduced one by one here. This extension never asks\n' +
        'ripgrep to use PCRE2: it does not pass -P, and it starts ripgrep with\n' +
        '--no-config.\n',
    );
    expect(text).toContain('[PCRE2 LICENCE.md]\n\nPCRE2 TEXT\n');
    expect(text.endsWith('PCRE2 TEXT\n'.concat('='.repeat(80), '\n'))).toBe(true);
  });
});

describe.skipIf(TEST_RIPGREP === null)('the pinned PCRE2 version', () => {
  it('is what the vendored ripgrep reports', () => {
    const out = execFileSync(TEST_RIPGREP as string, ['--pcre2-version'], { encoding: 'utf8' });
    expect(out).toContain(`PCRE2 ${RIPGREP_PCRE2_VERSION}`);
  });
});

describe('missingExpectedPackages', () => {
  it('is empty when every expected package is present', () => {
    expect(
      missingExpectedPackages([{ name: 'a' }, { name: 'b' }, { name: 'c' }], ['a', 'c']),
    ).toEqual([]);
  });
  it('names each expected package that is absent', () => {
    expect(missingExpectedPackages([{ name: 'a' }], ['a', 'zod', '@x/server'])).toEqual([
      'zod',
      '@x/server',
    ]);
  });
});

describe('embeddedPackagesIn', () => {
  const marker = (dir: string, rest = 'dist/index.js') =>
    `//#region ../../node_modules/.pnpm/${dir}/node_modules/${rest}\n`;

  it('finds a plain package, a scoped one and a peer-suffixed one', () => {
    const text = [
      marker('alpha@1.2.3', 'alpha/lib/a.js'),
      marker('@scope+beta@4.5.6', '@scope/beta/index.js'),
      marker('gamma@7.0.0_peer@2.0.0', 'gamma/x.js'),
    ].join('code;\n');
    expect(embeddedPackagesIn(text)).toEqual([
      { name: '@scope/beta', version: '4.5.6' },
      { name: 'alpha', version: '1.2.3' },
      { name: 'gamma', version: '7.0.0' },
    ]);
  });
  it('lists a repeated marker once and sorts by name then version in code-unit order', () => {
    const text = [
      marker('b@2.0.0'),
      marker('b@10.0.0'),
      marker('b@2.0.0', 'b/other.js'),
      marker('Z@1.0.0'),
    ].join('');
    expect(embeddedPackagesIn(text)).toEqual([
      { name: 'Z', version: '1.0.0' },
      { name: 'b', version: '10.0.0' },
      { name: 'b', version: '2.0.0' },
    ]);
  });
  it('is empty for text without a marker', () => {
    expect(embeddedPackagesIn('const a = 1;\n// node_modules/alpha/index.js\n')).toEqual([]);
  });
});

describe('embeddedLicenseDirs', () => {
  const root = path.join(path.sep, 'repo', 'embedded');
  it('maps each package to its pnpm-style folder under the root', () => {
    const dirs = embeddedLicenseDirs(
      [
        { name: 'alpha', version: '1.0.0' },
        { name: '@scope/beta', version: '2.0.0' },
      ],
      root,
      new Set(['alpha@1.0.0', '@scope+beta@2.0.0', 'unused@9.9.9']),
    );
    expect(dirs).toEqual([path.join(root, 'alpha@1.0.0'), path.join(root, '@scope+beta@2.0.0')]);
  });
  it('fails naming the package and the folder to add when one is missing', () => {
    const err = (() => {
      try {
        embeddedLicenseDirs([{ name: '@scope/beta', version: '2.0.0' }], root, new Set());
      } catch (e) {
        return e as Error;
      }
      return null;
    })();
    expect(err?.message).toContain('@scope/beta@2.0.0');
    expect(err?.message).toContain('scripts/licenses/embedded/@scope+beta@2.0.0/');
    expect(err?.message).toContain('npm tarball');
  });
});
