/**
 * `npm run bundle:build` — bundles `src/stdio-main.ts` into `bundle/dist/stdio-main.js` with
 * esbuild: one JavaScript file carrying everything the stdio server needs (tools, vault, storage,
 * its dependencies) and nothing it doesn't. Beside it, `bundle/dist/index-worker.js`: the index's
 * worker thread (`src/vault/index-worker.ts`), which the server starts from its own folder. This is the Claude Desktop bundle's whole server: no
 * Express, no authorization server, no tunnel supervisor, no CLI — `tests/bundle/build.test.ts`
 * greps the output for each of those and fails on a hit, so a stray import can't reintroduce
 * them silently.
 *
 * The version a bundled server reports is fixed HERE, at build time (`define`), from
 * package.json at this moment — see `src/version.ts` for why (the bundle carries no
 * package.json of its own to read at import time). `BRAINSTEM_BUILD_SHA`, read from the
 * environment same as the Docker build, still works at runtime for the `+<commit>` suffix.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { isMainModule } from '../src/is-main.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');

interface PackageJson {
  version: string;
}

/**
 * The package folder a metafile input path belongs to: everything up to and including the
 * package name (`@scope/name` when scoped) after the LAST `node_modules/`; null when the path is
 * not under `node_modules/`.
 */
export function packageRootOf(metafileKey: string): string | null {
  const marker = 'node_modules/';
  const at = metafileKey.lastIndexOf(marker);
  if (at === -1 || (at > 0 && metafileKey[at - 1] !== '/')) return null;
  const rest = metafileKey.slice(at + marker.length).split('/');
  const nameParts = rest[0]?.startsWith('@') ? 2 : 1;
  if (rest.length <= nameParts) return null;
  return metafileKey.slice(0, at + marker.length) + rest.slice(0, nameParts).join('/');
}

/**
 * The `name@version` of every package the text carries a pnpm bundler marker for
 * (`node_modules/.pnpm/<dir>/node_modules/`, `<dir>` = `name@version` or `@scope+name@version`,
 * optionally with a `_peer` suffix). Some packages (the MCP SDK's) ship other packages already
 * inlined in their own dist files; esbuild's metafile names only the shipper, these markers name
 * the rest. Unique, sorted by name then version in code-unit order.
 */
export function embeddedPackagesIn(sourceText: string): { name: string; version: string }[] {
  const found = new Map<string, { name: string; version: string }>();
  for (const m of sourceText.matchAll(/node_modules\/\.pnpm\/([^/\s]+)\/node_modules\//g)) {
    const dir = (m[1] ?? '').replace(/_.*$/, '');
    const at = dir.lastIndexOf('@');
    if (at <= 0) continue;
    const name = dir.slice(0, at).replace('+', '/');
    const version = dir.slice(at + 1);
    found.set(`${name}@${version}`, { name, version });
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...found.values()].sort((a, b) => cmp(a.name, b.name) || cmp(a.version, b.version));
}

export async function bundleBuild(): Promise<{
  version: string;
  outfile: string;
  /** The index's worker thread (`src/vault/index-worker.ts`), beside `outfile`: the server
   *  starts it from the folder its own file is in (`src/vault/index-pool.ts`). */
  workerOutfile: string;
  /** Absolute folder of every npm package that contributes bytes to the output. */
  packageDirs: string[];
  /** Packages inlined inside those packages' own files, not already in `packageDirs`. */
  embeddedPackages: { name: string; version: string }[];
}> {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as PackageJson;
  const outdir = path.join(repoRoot, 'bundle', 'dist');
  const outfile = path.join(outdir, 'stdio-main.js');
  const workerOutfile = path.join(outdir, 'index-worker.js');

  const result = await build({
    // The metafile's keys are relative to this folder, which `packageDirs` are resolved against,
    // whatever the caller's working directory is.
    absWorkingDir: repoRoot,
    // Two programs, each one whole file: the server, and the index worker it starts beside it
    // (a worker thread loads a file of its own). No code splitting: each carries what it uses.
    entryPoints: {
      'stdio-main': path.join(repoRoot, 'src', 'stdio-main.ts'),
      'index-worker': path.join(repoRoot, 'src', 'vault', 'index-worker.ts'),
    },
    outdir,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    // Everything reachable from stdio-main.ts is inlined — no runtime node_modules to carry, and
    // (together with the grep test) proof that only the stdio graph's own dependency tree is in
    // here, not the whole package's (Express, the auth server, the tunnel supervisor, the CLI).
    packages: 'bundle',
    sourcemap: 'external',
    minify: false,
    banner: {
      // Two things, both required for a CJS dependency (pino, in practice) bundled into ESM
      // output: the version comment, and a REAL `require` in module scope. esbuild's own CJS
      // interop shim falls back to `typeof require !== 'undefined' ? require : throw(...)` for a
      // `require(...)` call it could not statically resolve into an import (pino.js's own,
      // lazily-wrapped `require('node:os')` among them) — under `format: 'esm'` there is no
      // ambient `require`, so that throws at runtime ("Dynamic require of ... is not supported")
      // the first time such a module is touched. `createRequire(import.meta.url)` is Node's own
      // documented way to hand an ESM module a working `require`; declaring it as a top-level
      // `const require` here makes every one of esbuild's internal `typeof require` checks true,
      // for the whole bundle, with no per-dependency special-casing.
      js:
        `// brainstem-mcp v${pkg.version} — bundled stdio server (Claude Desktop extension / MCPB). Built from src/stdio-main.ts and src/vault/index-worker.ts by scripts/bundle-build.ts; do not edit directly.\n` +
        "import { createRequire as __brainstemCreateRequire } from 'node:module';\n" +
        'const require = __brainstemCreateRequire(import.meta.url);',
    },
    define: {
      'process.env.BRAINSTEM_BUNDLE_VERSION': JSON.stringify(pkg.version),
    },
    logLevel: 'info',
    metafile: true,
  });

  if (result.warnings.length > 0) {
    for (const w of result.warnings) console.warn(w.text);
  }

  // Every output that ships (both programs; not their source maps), so a package only the worker
  // carries still has its licence in THIRD-PARTY-LICENSES.txt.
  const outputs = Object.values(result.metafile.outputs).filter((o) => o.entryPoint !== undefined);
  const roots = new Set<string>();
  const embedded = new Map<string, { name: string; version: string }>();
  for (const output of outputs) {
    for (const [key, input] of Object.entries(output.inputs)) {
      if (input.bytesInOutput <= 0) continue;
      const root = packageRootOf(key);
      if (root === null) continue;
      roots.add(path.resolve(repoRoot, root));
      for (const e of embeddedPackagesIn(readFileSync(path.join(repoRoot, key), 'utf8'))) {
        embedded.set(`${e.name}@${e.version}`, e);
      }
    }
  }
  const packageDirs = [...roots].sort();
  const direct = new Set(
    packageDirs.map((dir) => {
      const json = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      return `${json.name}@${json.version}`;
    }),
  );
  const embeddedPackages = [...embedded.entries()]
    .filter(([id]) => !direct.has(id))
    .map(([, e]) => e)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
  return { version: pkg.version, outfile, workerOutfile, packageDirs, embeddedPackages };
}

const isMain = isMainModule(import.meta.url);

if (isMain) {
  const started = Date.now();
  const { version, outfile, workerOutfile } = await bundleBuild();
  console.log(
    `bundled stdio-main.ts v${version} -> ${path.relative(repoRoot, outfile)} and ` +
      `index-worker.ts -> ${path.relative(repoRoot, workerOutfile)} in ${Date.now() - started}ms`,
  );
}
