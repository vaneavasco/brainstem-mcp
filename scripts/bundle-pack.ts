/**
 * `npm run bundle` — the whole Claude Desktop bundle: `bundle:build` + the manifest and icon +
 * a copied LICENSE and a short in-bundle README excerpt, `mcpb validate`, then `mcpb pack` into
 * `release/brainstem-mcp-<version>.mcpb`, a second copy at the fixed name
 * `release/brainstem-mcp.mcpb` (so `…/releases/latest/download/brainstem-mcp.mcpb` never
 * changes), and `release/SHA256SUMS` covering both.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { unzipSync } from 'fflate';
import { bundleBuild } from './bundle-build.ts';
import {
  collectThirdPartyLicenses,
  missingExpectedPackages,
  renderThirdPartyLicenses,
} from './bundle-licenses.ts';
import { writeIcon, writeManifest } from './bundle-manifest.ts';
import {
  RIPGREP_ASSETS,
  RIPGREP_LICENSE_FILES,
  RIPGREP_PCRE2_VERSION,
  RIPGREP_VERSION,
  type RipgrepAsset,
  vendorRipgrep,
} from './ripgrep-vendor.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const bundleDir = path.join(repoRoot, 'bundle');
const releaseDir = path.join(repoRoot, 'release');
const mcpbBin = path.join(repoRoot, 'node_modules', '.bin', 'mcpb');

const BUNDLE_README = `# brainstem-mcp

A single-user, self-hosted MCP server giving Claude read/write access to your Obsidian vault —
search, query by frontmatter, edit notes/canvases/bases, safe concurrent writes.

This \`.mcpb\` is the **stdio** server only: no port, no account, no network — it runs as your
own OS user against the vault folder you choose during install. The path policy, size limits
and optimistic-concurrency checks that protect the vault from the model apply exactly as they
do everywhere else this server runs (Docker + a tunnel, or \`claude mcp add\`).

Search runs on ripgrep ${RIPGREP_VERSION}, included in this bundle (\`vendor/ripgrep/\`: the unmodified official
binaries for Windows x64, macOS arm64 and x64, Linux x64; see \`vendor/ripgrep/NOTICE.md\`). Where it
cannot run, the server uses \`rg\` from \`PATH\` if there is one, else its builtin engine (a reduced
regex syntax) — \`brainstem_ping\`'s \`search\` block says which.

The licence texts of the npm packages built into the server (including those the MCP SDK ships
pre-bundled inside its own files), and of PCRE2 (which the ripgrep binaries include), are in \`THIRD-PARTY-LICENSES.txt\`.

Full documentation, source and the changelog: <https://github.com/vaneavasco/brainstem-mcp>.
`;

interface PackageJson {
  version: string;
}

async function copyLicenseAndReadme(): Promise<void> {
  await fs.copyFile(path.join(repoRoot, 'LICENSE'), path.join(bundleDir, 'LICENSE'));
  await fs.writeFile(path.join(bundleDir, 'README.md'), BUNDLE_README, 'utf8');
}

/** Packages the generated text must name; if one is missing, the package detection broke. */
const EXPECTED_PACKAGES = ['@modelcontextprotocol/server', 'zod'];

/**
 * The folder under `embeddedRoot` for each embedded package (pnpm's naming: `name@version`,
 * `@scope+name@version`), given the folder names `present` there. Throws, naming the first
 * package without one, so the pack fails instead of shipping an incomplete licence file.
 */
export function embeddedLicenseDirs(
  embedded: readonly { name: string; version: string }[],
  embeddedRoot: string,
  present: ReadonlySet<string>,
): string[] {
  return embedded.map(({ name, version }) => {
    const dir = `${name.replace('/', '+')}@${version}`;
    if (!present.has(dir)) {
      throw new Error(
        `${name}@${version} is built into the server inside another package's files, but ` +
          `has no licence folder: add scripts/licenses/embedded/${dir}/ from its npm tarball ` +
          '(a trimmed package.json and the licence files, verbatim)',
      );
    }
    return path.join(embeddedRoot, dir);
  });
}

async function writeThirdPartyLicenses(
  packageDirs: string[],
  embeddedPackages: { name: string; version: string }[],
): Promise<void> {
  const embeddedRoot = path.join(repoRoot, 'scripts', 'licenses', 'embedded');
  const present = new Set(
    (await fs.readdir(embeddedRoot, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name),
  );
  const packages = await collectThirdPartyLicenses([
    ...packageDirs,
    ...embeddedLicenseDirs(embeddedPackages, embeddedRoot, present),
  ]);
  for (const name of missingExpectedPackages(packages, EXPECTED_PACKAGES)) {
    throw new Error(
      `THIRD-PARTY-LICENSES.txt would have no entry for ${name}: the build's package list is wrong`,
    );
  }
  const pcre2LicenceText = await fs
    .readFile(path.join(repoRoot, 'scripts', 'licenses', 'PCRE2-LICENCE.md'), 'utf8')
    .then((t) => t.replace(/\r\n?/g, '\n'));
  const text = renderThirdPartyLicenses(packages, {
    version: RIPGREP_VERSION,
    pcre2Version: RIPGREP_PCRE2_VERSION,
    pcre2LicenceText,
  });
  await fs.writeFile(path.join(bundleDir, 'THIRD-PARTY-LICENSES.txt'), text, 'utf8');
}

async function copyVendoredRipgrep(): Promise<void> {
  const source = path.join(repoRoot, 'vendor', 'ripgrep');
  await vendorRipgrep({ vendorDir: source });
  const target = path.join(bundleDir, 'vendor');
  await fs.rm(target, { recursive: true, force: true });
  // An allowlist, not a folder copy: only what the pinned table names is shipped, so a stale
  // target folder or a leftover temporary file in a local vendor/ never reaches the bundle.
  const copy = async (rel: string, mode?: number): Promise<void> => {
    const to = path.join(target, 'ripgrep', rel);
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(path.join(source, rel), to);
    if (mode !== undefined) await fs.chmod(to, mode);
  };
  for (const asset of RIPGREP_ASSETS) await copy(path.join(asset.target, asset.binary), 0o755);
  for (const rel of ['NOTICE.md', ...RIPGREP_LICENSE_FILES]) await copy(rel);
}

/**
 * Reads the packed archive's entry names and throws, naming every missing one, unless it holds
 * the server, the manifest, the third-party licence texts, the ripgrep notice and one binary per asset.
 */
export async function verifyPackedBundle(
  mcpbPath: string,
  assets: readonly RipgrepAsset[] = RIPGREP_ASSETS,
): Promise<void> {
  // The filter sees every entry's name and keeps none, so no entry is inflated. The names are
  // collected here, as a side effect: this relies on fflate calling the filter for every entry.
  const names = new Set<string>();
  unzipSync(await fs.readFile(mcpbPath), {
    filter: (file) => {
      names.add(file.name);
      return false;
    },
  });
  const required = [
    'dist/stdio-main.js',
    'manifest.json',
    'THIRD-PARTY-LICENSES.txt',
    'vendor/ripgrep/NOTICE.md',
    ...RIPGREP_LICENSE_FILES.map((f) => `vendor/ripgrep/${f}`),
    ...assets.map((a) => `vendor/ripgrep/${a.target}/${a.binary}`),
  ];
  const missing = required.filter((n) => !names.has(n));
  if (missing.length > 0) {
    throw new Error(`${path.basename(mcpbPath)} is missing: ${missing.join(', ')}`);
  }
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256')
    .update(await fs.readFile(file))
    .digest('hex');
}

export interface BundlePackResult {
  version: string;
  versionedPath: string;
  fixedPath: string;
  sumsPath: string;
}

export async function bundlePack(): Promise<BundlePackResult> {
  const { version, packageDirs, embeddedPackages } = await bundleBuild();
  await writeManifest(path.join(bundleDir, 'manifest.json'));
  await writeIcon(path.join(bundleDir, 'icon.png'));
  await copyLicenseAndReadme();
  await writeThirdPartyLicenses(packageDirs, embeddedPackages);
  await copyVendoredRipgrep();

  // Fails loudly (non-zero exit, thrown by execFileSync) on a manifest the schema rejects —
  // exactly what a person running `npm run bundle` by hand would see.
  execFileSync(mcpbBin, ['validate', path.join(bundleDir, 'manifest.json')], { stdio: 'inherit' });

  await fs.mkdir(releaseDir, { recursive: true });
  const versionedName = `brainstem-mcp-${version}.mcpb`;
  const versionedPath = path.join(releaseDir, versionedName);
  execFileSync(mcpbBin, ['pack', bundleDir, versionedPath], { stdio: 'inherit' });

  const fixedPath = path.join(releaseDir, 'brainstem-mcp.mcpb');
  await verifyPackedBundle(versionedPath);
  await fs.copyFile(versionedPath, fixedPath);
  await verifyPackedBundle(fixedPath);

  const sumsPath = path.join(releaseDir, 'SHA256SUMS');
  const lines = [
    `${await sha256(versionedPath)}  ${versionedName}`,
    `${await sha256(fixedPath)}  brainstem-mcp.mcpb`,
  ];
  await fs.writeFile(sumsPath, `${lines.join('\n')}\n`, 'utf8');

  return { version, versionedPath, fixedPath, sumsPath };
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const pkg = JSON.parse(
    await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as PackageJson;
  const started = Date.now();
  const result = await bundlePack();
  const [versionedStat, fixedStat] = await Promise.all([
    fs.stat(result.versionedPath),
    fs.stat(result.fixedPath),
  ]);
  console.log(
    `packed brainstem-mcp v${pkg.version} -> ${path.relative(repoRoot, result.versionedPath)} ` +
      `(${(versionedStat.size / 1024 / 1024).toFixed(2)} MiB) and ` +
      `${path.relative(repoRoot, result.fixedPath)} (${(fixedStat.size / 1024 / 1024).toFixed(2)} MiB) ` +
      `in ${Date.now() - started}ms`,
  );
}
