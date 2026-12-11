/**
 * `npm run bundle:manifest` (part of `npm run bundle`) — generates `bundle/manifest.json` from
 * `package.json` plus a static template. The version is never hand-edited: it is read from
 * `package.json` at generation time, the same source `tests/release/version-consistency.test.ts`
 * checks against. The `tools` list is generated too, from the real tool registry
 * (`registerVaultTools`, the same function `src/mcp/factory.ts` calls) rather than typed out by
 * hand, so it cannot drift from what the bundle actually serves.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { isMainModule } from '../src/is-main.ts';
import { VAULT_PROMPTS, type VaultPrompt } from '../src/mcp/prompts.ts';
import { registerVaultTools } from '../src/tools/register.ts';
import { createLocalRuntime, type VaultRuntime } from '../src/vault/runtime.ts';
import { renderIconPng } from './bundle-icon.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');

interface PackageJson {
  version: string;
  description: string;
  license: string;
  author: string;
  repository: { type: string; url: string };
  homepage: string;
}

export interface ManifestTool {
  name: string;
  description?: string;
}

/** MCPB v0.3's own prompt shape (`node_modules/@anthropic-ai/mcpb/dist/mcpb-manifest-v0.3.schema.json`
 *  → `properties.prompts`): `arguments` is just the names, and `text` is the prompt rendered with
 *  every argument left as its own `{name}` placeholder — Claude Desktop substitutes it, not us. */
export interface ManifestPrompt {
  name: string;
  description: string;
  arguments: string[];
  text: string;
}

/** `VAULT_PROMPTS` (`src/mcp/prompts.ts`) rendered into the MCPB manifest shape: each argument
 *  left as its own `{name}` placeholder, MCPB's own convention for a prompt's stored `text`. */
export function manifestPrompts(prompts: readonly VaultPrompt[]): ManifestPrompt[] {
  return prompts.map((p) => ({
    name: p.name,
    description: p.description,
    arguments: p.args.map((a) => a.name),
    text: p.text(Object.fromEntries(p.args.map((a) => [a.name, `{${a.name}}`]))),
  }));
}

/**
 * Boots a real (throwaway) vault runtime and registers the real vault tools onto a fresh
 * `McpServer` — no HTTP, no stdio, just an in-memory transport pair — so this list is exactly
 * what `registerVaultTools` produces, the same call `createVaultServer` makes for both the HTTP
 * and the stdio server. `brainstem_ping`/`brainstem_guide` are registered directly by
 * `src/mcp/factory.ts`, not by `registerVaultTools`, and are intentionally left out here: they
 * are server plumbing, not vault tools a user picks the extension for.
 */
export async function generateToolList(): Promise<ManifestTool[]> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-manifest-'));
  let runtime: VaultRuntime | undefined;
  try {
    runtime = await createLocalRuntime({
      vaultPath: tmpDir,
      ripgrepPath: null,
      stateDir: path.join(tmpDir, '_brainstem'),
    });
    const server = new McpServer({ name: 'brainstem-mcp-manifest-gen', version: '0.0.0' });
    registerVaultTools(server, { runtime, log: () => {}, warn: () => {}, readOnly: false });

    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: 'bundle-manifest-generator', version: '0.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    await client.close();
    await server.close();
    return tools
      .map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    if (runtime) await runtime.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

/** Pure — takes everything it needs as arguments, so `tests/release/version-consistency.test.ts`
 *  (and any other test) can check its shape without touching the filesystem or booting a vault.
 *  `prompts` is `VAULT_PROMPTS` itself (a plain, synchronous import — unlike `tools`, it needs no
 *  vault runtime to produce), mapped here to the MCPB shape by `manifestPrompts`. */
export function buildManifest(
  pkg: PackageJson,
  tools: ManifestTool[],
  prompts: readonly VaultPrompt[],
): Record<string, unknown> {
  return {
    manifest_version: '0.3',
    name: 'brainstem-mcp',
    display_name: 'Brainstem',
    version: pkg.version,
    // package.json describes the whole repository (Docker, the tunnel): this file describes what
    // is installed, which is the stdio server alone.
    description:
      'Read and write an Obsidian vault on this machine from Claude Desktop: search, query, edit — ' +
      'no server, no account, no network.',
    long_description:
      'Read and write your Obsidian vault from Claude Desktop: search, query by frontmatter, edit notes, canvases and bases, keep links intact on rename, and stay safe with optimistic-concurrency writes. Runs entirely on your machine — no server, no account, no network port. Fast full-text and regex search with the bundled ripgrep: nothing else to install.',
    author: { name: pkg.author, url: pkg.homepage },
    repository: pkg.repository,
    homepage: pkg.homepage,
    license: pkg.license,
    icon: 'icon.png',
    keywords: ['obsidian', 'vault', 'notes', 'knowledge-base', 'markdown', 'search'],
    server: {
      type: 'node',
      entry_point: 'dist/stdio-main.js',
      // Every `${...}` below is MCPB's OWN placeholder syntax (substituted by Claude Desktop at
      // launch — see `getMcpConfigForManifest` in @anthropic-ai/mcpb's shared/config.js), not a
      // JS template literal: these must stay plain, single-quoted strings.
      mcp_config: {
        command: 'node',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB placeholder, not JS
        args: ['${__dirname}/dist/stdio-main.js', '--vault', '${user_config.vault}'],
        env: {
          // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB placeholder, not JS
          VAULT_READ_ONLY: '${user_config.read_only}',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB placeholder, not JS
          VAULT_TIMEZONE: '${user_config.timezone}',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB placeholder, not JS
          DAILY_NOTES_FOLDER: '${user_config.daily_notes_folder}',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: MCPB placeholder, not JS
          VAULT_WATCH_POLL_MS: '${user_config.watch_poll_ms}',
        },
      },
    },
    tools,
    tools_generated: false,
    prompts: manifestPrompts(prompts),
    user_config: {
      vault: {
        type: 'directory',
        title: 'Vault folder',
        description:
          'The Obsidian vault folder this server reads and writes. Any folder works, including an empty one — this creates nothing outside it.',
        required: true,
      },
      read_only: {
        type: 'boolean',
        title: 'Read-only',
        description:
          'Offer only the tools that read, search and list — nothing that can change a note, canvas or file. Recommended for a vault you only want to ask questions about, or one synced between people.',
        required: false,
        default: false,
      },
      timezone: {
        type: 'string',
        title: 'Timezone',
        description:
          'For daily notes. An IANA name from the tz database, region/city, such as Europe/Berlin, Europe/Bucharest or America/New_York. A form like EEST, GMT+2 or UTC+3 is not one and is ignored (UTC is used). Leave as UTC if unsure.',
        required: false,
        default: 'UTC',
      },
      daily_notes_folder: {
        type: 'string',
        title: 'Daily notes folder',
        description:
          'Vault-relative folder daily notes are read from and appended to (e.g. Daily). Leave blank for the vault root.',
        required: false,
        default: '',
      },
      watch_poll_ms: {
        type: 'number',
        title: 'Check for changes by scanning (ms)',
        description:
          'Only for a vault on a network drive or a cloud-synced folder, where changes made outside Claude can show up late (up to five minutes, at the next timed check). Then type 2000: the vault is scanned every 2 seconds (any value from 250 to 60000). 0 turns it off, which is right for a folder on this computer.',
        required: false,
        default: 0,
        min: 0,
        max: 60_000,
      },
    },
    compatibility: {
      // Measured 2026-09-21 (Phase 0 of the Claude Desktop integration plan): the first Desktop
      // build seen carrying Node 24, on Windows 11 (Claude_2.2553.1.0_x64) and confirmed on
      // macOS/Apple silicon the same day.
      claude_desktop: '>=2.2553.1',
      platforms: ['darwin', 'win32', 'linux'],
      runtimes: { node: '>=24' },
    },
  };
}

export async function writeManifest(outPath: string): Promise<Record<string, unknown>> {
  const pkg = JSON.parse(
    await fs.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as PackageJson;
  const tools = await generateToolList();
  const manifest = buildManifest(pkg, tools, VAULT_PROMPTS);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** 512×512 is `mcpb validate`'s own recommended size for the best display in Claude Desktop. */
export async function writeIcon(outPath: string): Promise<void> {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, renderIconPng(512));
}

const isMain = isMainModule(import.meta.url);

if (isMain) {
  const manifestPath = path.join(repoRoot, 'bundle', 'manifest.json');
  const iconPath = path.join(repoRoot, 'bundle', 'icon.png');
  const manifest = await writeManifest(manifestPath);
  await writeIcon(iconPath);
  console.log(
    `wrote ${path.relative(repoRoot, manifestPath)} (v${(manifest as { version: string }).version}, ${(manifest.tools as unknown[]).length} tools, ${(manifest.prompts as unknown[]).length} prompts) and ${path.relative(repoRoot, iconPath)}`,
  );
}
