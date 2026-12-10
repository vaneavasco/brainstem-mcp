/**
 * The licence texts that travel in the Claude Desktop bundle. The bundle is one esbuild output
 * file with every npm dependency inlined, so the packages' own licence files are not next to
 * the code any more: `collectThirdPartyLicenses` reads them from the package folders the build
 * reported, and `renderThirdPartyLicenses` writes them, plus the ripgrep/PCRE2 section, into one
 * plain-text file (`THIRD-PARTY-LICENSES.txt` at the bundle root).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface ThirdPartyPackage {
  name: string;
  version: string;
  /** SPDX id or expression from package.json. */
  license: string;
  /** Repository URL from package.json, if any. */
  source: string | null;
  /** Licence / notice files found in the package folder, verbatim (LF line ends). */
  files: { name: string; text: string }[];
}

const LICENCE_FILE = /^(licen[sc]e|copying|notice)([.-][\w.-]+)?$/i;
// `license-checker.js` fits the pattern above but is code, not a licence text.
const CODE_FILE = /\.(?:[cm]?[jt]s|json|map)$/i;

interface RawPackageJson {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  licenses?: { type?: string }[];
  repository?: string | { url?: string };
}

function licenseOf(json: RawPackageJson): string | null {
  if (typeof json.license === 'string' && json.license !== '') return json.license;
  if (typeof json.license === 'object' && json.license?.type) return json.license.type;
  if (Array.isArray(json.licenses)) {
    const types = json.licenses.map((l) => l.type).filter((t): t is string => !!t);
    if (types.length > 0) return types.join(' OR ');
  }
  return null;
}

/**
 * The repository field as a web address: npm's `user/repo` and `github:user/repo` shorthands and
 * the git / ssh forms of a GitHub URL become `https://github.com/user/repo`; a trailing `.git` is
 * dropped; anything else is kept as written.
 */
export function sourceOf(json: RawPackageJson): string | null {
  const repo = typeof json.repository === 'string' ? json.repository : json.repository?.url;
  if (!repo) return null;
  const shorthand = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(repo);
  if (shorthand) return `https://github.com/${shorthand[1]?.replace(/\.git$/, '')}`;
  const gitForm = /^(?:git\+)?(?:https|git|ssh):\/\/(?:git@)?(.+)$/.exec(repo);
  if (gitForm) return `https://${gitForm[1]?.replace(/\.git$/, '')}`;
  return repo;
}

function normalise(text: string): string {
  const lf = text.replace(/\r\n?/g, '\n');
  return lf.endsWith('\n') ? lf : `${lf}\n`;
}

export async function collectThirdPartyLicenses(
  packageDirs: string[],
): Promise<ThirdPartyPackage[]> {
  const byId = new Map<string, ThirdPartyPackage>();
  for (const dir of packageDirs) {
    const json = JSON.parse(
      await fs.readFile(path.join(dir, 'package.json'), 'utf8'),
    ) as RawPackageJson;
    const name = json.name ?? path.basename(dir);
    const version = json.version ?? '0.0.0';
    const id = `${name}@${version}`;
    if (byId.has(id)) continue;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const names = entries
      .filter((e) => e.isFile() && LICENCE_FILE.test(e.name) && !CODE_FILE.test(e.name))
      .map((e) => e.name)
      .sort();
    const files = await Promise.all(
      names.map(async (n) => ({
        name: n,
        text: normalise(await fs.readFile(path.join(dir, n), 'utf8')),
      })),
    );
    const license = licenseOf(json);
    if (license === null && files.length === 0) {
      throw new Error(`${id} states no licence (no licence field, no licence file) in ${dir}`);
    }
    byId.set(id, {
      name,
      version,
      license: license ?? 'see the licence files below',
      source: sourceOf(json),
      files,
    });
  }
  // Plain code-unit order, never localeCompare: that follows the machine's locale, and the file
  // must be byte-identical wherever it is built.
  return [...byId.values()].sort(
    (a, b) => compareCodeUnits(a.name, b.name) || compareCodeUnits(a.version, b.version),
  );
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The names from `expected` that `packages` does not contain: if one is missing, the detection of
 * the bundle's packages broke and the licence file would be silently incomplete.
 */
export function missingExpectedPackages(
  packages: readonly { name: string }[],
  expected: readonly string[],
): string[] {
  return expected.filter((name) => !packages.some((p) => p.name === name));
}

const HEAVY = '='.repeat(80);
const LIGHT = '-'.repeat(80);

export function renderThirdPartyLicenses(
  packages: ThirdPartyPackage[],
  ripgrep: { version: string; pcre2Version: string; pcre2LicenceText: string },
): string {
  const out: string[] = [
    'THIRD-PARTY LICENSES',
    '',
    'This extension contains the software listed below. Each section gives the',
    'package, its licence and the licence text as its authors ship it.',
    '',
  ];
  for (const p of packages) {
    out.push(HEAVY, `${p.name}@${p.version}`, `License: ${p.license}`);
    if (p.source !== null) out.push(`Source: ${p.source}`);
    out.push(LIGHT);
    if (p.files.length === 0) {
      out.push('(this package ships no licence file; see its source for the text)');
    } else {
      out.push(p.files.map((f) => `[${f.name}]\n\n${f.text.replace(/\n$/, '')}`).join('\n\n'));
    }
  }
  out.push(
    HEAVY,
    `ripgrep ${ripgrep.version} (vendor/ripgrep/)`,
    'License: MIT OR Unlicense',
    'Source: https://github.com/BurntSushi/ripgrep',
    LIGHT,
    "The four binaries are the unmodified official release builds; ripgrep's own",
    'licence files are next to them in vendor/ripgrep/ (see NOTICE.md there).',
    `They statically include PCRE2 ${ripgrep.pcre2Version}, whose licence follows. They also`,
    'contain other components compiled in by the ripgrep project - Rust crates',
    `(listed in ripgrep's Cargo.lock at the ${ripgrep.version} tag), the Rust standard`,
    'library and, in the Linux build, the musl C library - under their own',
    'licences, which are not reproduced one by one here. This extension never asks',
    'ripgrep to use PCRE2: it does not pass -P, and it starts ripgrep with',
    '--no-config.',
    '',
    '[PCRE2 LICENCE.md]',
    '',
    ripgrep.pcre2LicenceText.replace(/\n$/, ''),
    HEAVY,
    '',
  );
  return out.join('\n');
}
