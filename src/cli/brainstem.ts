import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import { Command, Option } from 'commander';
import { isMainModule } from '../is-main.ts';
import { runStdioServer } from '../stdio-main.ts';
import { RESERVED_DIR } from '../storage/path-policy.ts';
import { locateRipgrep } from '../storage/ripgrep-locate.ts';
import { SERVER_INFO } from '../version.ts';
import { COMMANDS, renderHelpText } from './catalog.ts';
import { runDoctor } from './commands/doctor.ts';
import { runDown } from './commands/down.ts';
import { runLogs } from './commands/logs.ts';
import { runRevokeAll } from './commands/revoke-all.ts';
import { runSecretRotate, runSecretShow } from './commands/secret.ts';
import { runSetup, type SetupDeps, type SetupIO, type SetupMode } from './commands/setup.ts';
import { runStart } from './commands/start.ts';
import { runStatus, type StatusDeps } from './commands/status.ts';
import { runUp, type UpDeps } from './commands/up.ts';
import { runUpdate } from './commands/update.ts';
import { runUrl, type UrlDeps } from './commands/url.ts';
import { runVaultSet, runVaultShow } from './commands/vault.ts';
import { type ComposeRunner, createComposeRunner } from './docker.ts';
import { parseEnv } from './env-file.ts';
import { resolveImageTag } from './image-tag.ts';
import { localBaseUrlOf } from './local-address.ts';
import { stdioEnv } from './stdio-env.ts';
import { createSystemProbe } from './system.ts';
import { tunnelUrlReader } from './tunnel-url.ts';
import type { VaultPathContext } from './vault-path.ts';

/** Where the local stdio server, run from this checkout, looks for a vendored ripgrep. */
const checkoutVendorDir = path.join(import.meta.dirname, '..', '..', 'vendor', 'ripgrep');
const doctorRipgrep = () => locateRipgrep({ vendorDir: checkoutVendorDir });

/** The ripgrep fetch state `doctor` reports (the stdio action's fetch is in ripgrep-fetch.ts). */
const doctorRipgrepFetch = async () => {
  const { readFetchFailure, FETCH_OPT_OUT_VAR } = await import('./ripgrep-fetch.ts');
  return {
    failedAt: await readFetchFailure(checkoutVendorDir),
    disabled: process.env[FETCH_OPT_OUT_VAR] === '1',
  };
};

const NON_INTERACTIVE_MESSAGE =
  'pass --vault (and --tunnel-token/--public-url or the answers cannot be prompted)';

function createIO(): SetupIO {
  if (!process.stdin.isTTY) {
    const fail = (): never => {
      throw new Error(NON_INTERACTIVE_MESSAGE);
    };
    return {
      prompt: async () => fail(),
      confirm: async () => fail(),
      // A `select` call that carries a default (only the mode question does, today) answers
      // it instead of failing: it's the one prompt whose absence must not break a script or
      // launch that predates --mode (see setup.ts's resolveMode).
      async select<T extends string>(
        _q: string,
        _choices: Array<{ value: T; name: string }>,
        opts?: { default?: T },
      ): Promise<T> {
        if (opts?.default !== undefined) return opts.default;
        return fail();
      },
      print: (line) => console.log(line),
    };
  }
  return {
    prompt: (question, opts) =>
      input({ message: question, default: opts.default, validate: opts.validate }),
    confirm: (question, def) => confirm({ message: question, default: def }),
    select: (question, choices, opts) =>
      select({ message: question, choices, default: opts?.default }),
    print: (line) => console.log(line),
  };
}

async function readFile(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function writeFile(p: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, text, 'utf8');
}

function createVaultCtx(repoDir: string): VaultPathContext {
  return {
    home: os.homedir(),
    repoDir,
    platform: process.platform,
    async stat(p) {
      try {
        const s = await fs.stat(p);
        return { isDirectory: () => s.isDirectory() };
      } catch {
        return null;
      }
    },
    async probeWrite(p) {
      const probe = path.join(
        p,
        `.brainstem-write-test-${process.pid}-${randomBytes(4).toString('hex')}`,
      );
      try {
        await fs.writeFile(probe, '');
        await fs.rm(probe, { force: true });
        return true;
      } catch {
        return false;
      }
    },
  };
}

function buildSetupDeps(repoDir: string): SetupDeps {
  return {
    cwd: repoDir,
    io: createIO(),
    env: process.env,
    platform: process.platform,
    uid: process.platform === 'linux' ? process.getuid?.() : undefined,
    gid: process.platform === 'linux' ? process.getgid?.() : undefined,
    readFile,
    writeFile,
    vaultCtx: createVaultCtx(repoDir),
    randomSecret: () => randomBytes(32).toString('base64url'),
    timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    dockerAvailable: async () =>
      (await createSystemProbe().exec('docker', ['--version'])).code === 0,
  };
}

/** Parses `.env` from `repoDir`, or `null` when the file doesn't exist yet. */
async function loadEnvMapOrNull(repoDir: string): Promise<Map<string, string> | null> {
  const text = await readFile(path.join(repoDir, '.env'));
  return text === null ? null : parseEnv(text);
}

async function loadEnvMap(repoDir: string): Promise<Map<string, string>> {
  const env = await loadEnvMapOrNull(repoDir);
  if (env === null) {
    throw new Error('.env not found — run `./brainstem setup` first');
  }
  return env;
}

/**
 * The deps each of these commands runs with, built from the `.env` map: every request to the
 * local app goes to `localBaseUrlOf(env)`, i.e. the address the port is published on.
 */
export function urlDepsOf(env: Map<string, string>, print: (line: string) => void): UrlDeps {
  return { fetchImpl: globalThis.fetch, print, localBaseUrl: localBaseUrlOf(env) };
}

export function statusDepsOf(
  repoDir: string,
  env: Map<string, string>,
  print: (line: string) => void,
): StatusDeps {
  return {
    env,
    vaultCtx: createVaultCtx(repoDir),
    compose: createComposeRunner(repoDir),
    fetchImpl: globalThis.fetch,
    print,
    localBaseUrl: localBaseUrlOf(env),
  };
}

export function upDepsOf(
  repoDir: string,
  env: Map<string, string>,
  print: (line: string) => void,
  compose: ComposeRunner = createComposeRunner(repoDir),
): UpDeps {
  return {
    compose,
    env,
    print,
    fetchImpl: globalThis.fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    localBaseUrl: localBaseUrlOf(env),
    imageTag: () => resolveImageTag(createSystemProbe().exec, repoDir),
    tunnelUrl: tunnelUrlReader(env),
  };
}

function stateFileOf(env: Map<string, string>): string {
  const vaultPath = env.get('VAULT_PATH') ?? '';
  if (vaultPath === '') {
    throw new Error('VAULT_PATH is missing from .env — run ./brainstem setup');
  }
  return path.join(vaultPath, RESERVED_DIR, 'state.json');
}

async function runAction(fn: () => Promise<number>): Promise<void> {
  try {
    process.exitCode = await fn();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

/** The catalog summary for `name` — `.description()`'s single source of truth. */
function summaryOf(name: string): string {
  const info = COMMANDS.find((c) => c.name === name);
  if (info === undefined) {
    throw new Error(`catalog.ts has no entry for "${name}"`);
  }
  return info.summary;
}

/**
 * Inherit-stdio process runner for `update`'s `npm ci` and its restart child.
 *
 * `shell: true` on Windows only: npm is `npm.cmd` there, and `CreateProcess`
 * cannot run a `.cmd` directly (ENOENT/EINVAL), which made `update` a no-op on
 * Windows. Every command and argument reaching this runner is a compile-time
 * constant (`npm ci --omit=dev`, `<node> src/cli/brainstem.ts up --build`), so
 * the shell adds no injection surface — but `process.execPath` routinely
 * contains a space (`C:\Program Files\nodejs\node.exe`), which cmd.exe would
 * split, so quote the command when it does.
 */
function createProcessRunner(cwd: string): (cmd: string, args: string[]) => Promise<number> {
  const shell = process.platform === 'win32';
  return (cmd, args) =>
    new Promise((resolve) => {
      const command = shell && /\s/.test(cmd) ? `"${cmd}"` : cmd;
      const child = spawn(command, args, { cwd, stdio: 'inherit', shell });
      child.on('error', (err) => {
        // Without this an unspawnable `npm`/`node` failed with an exit code and
        // no explanation at all.
        console.error(err.message);
        resolve(1);
      });
      child.on('close', (code) => resolve(code ?? 1));
    });
}

export function buildProgram(
  repoDir: string = path.resolve(import.meta.dirname, '..', '..'),
): Command {
  const program = new Command();
  program.name('brainstem').description('brainstem-mcp CLI: setup, run and manage your instance');
  // Needs only Node (no Docker): the launcher (`brainstem`/`brainstem.cmd`) skips its Docker
  // check for --version, same as --help/-h/help and stdio.
  program.version(SERVER_INFO.version);
  program.addHelpText('after', `\n${renderHelpText()}\n`);
  program.showHelpAfterError();

  program
    .command('start')
    .description(summaryOf('start'))
    .option('--vault <path>', 'absolute path to your Obsidian vault (used on first run)')
    .option('--tunnel-token <token>', 'Cloudflare tunnel token (used on first run)')
    .option(
      '--public-url <url>',
      'public https URL for the Cloudflare tunnel (used on first run, with --tunnel-token)',
    )
    .option('--build', 'build the image locally instead of pulling the prebuilt one')
    .option('--no-build', 'never build: pull the prebuilt image, or reuse the last local build')
    .action(
      async (opts: {
        vault?: string;
        tunnelToken?: string;
        publicUrl?: string;
        build?: boolean;
      }) => {
        const print = (line: string) => console.log(line);
        await runAction(() =>
          runStart({
            print,
            doctor: async ({ prerequisitesOnly }) =>
              runDoctor({
                probe: createSystemProbe(),
                // The full run needs `.env`; the prerequisites-only run is the
                // one that happens because there isn't one yet.
                env: prerequisitesOnly ? null : await loadEnvMapOrNull(repoDir),
                vaultCtx: createVaultCtx(repoDir),
                print,
                locateRipgrep: doctorRipgrep,
                ripgrepFetch: doctorRipgrepFetch,
                prerequisitesOnly,
              }),
            hasEnv: async () => (await loadEnvMapOrNull(repoDir)) !== null,
            setup: () =>
              runSetup(
                {
                  // `start` always means Docker + tunnel — it goes straight on to `up`
                  // (Docker), which a local-mode .env (no OWNER_SECRET, no TUNNEL_MODE)
                  // could never satisfy — so it skips the "how will Claude reach this
                  // vault?" question that a plain `./brainstem setup` asks first.
                  mode: 'tunnel',
                  vault: opts.vault,
                  tunnelToken: opts.tunnelToken,
                  publicUrl: opts.publicUrl,
                  // `start` continues straight into `up`; setup's own
                  // "Next: ./brainstem up" would be a wrong instruction here.
                  printNext: false,
                },
                buildSetupDeps(repoDir),
              ),
            up: async () => {
              const env = await loadEnvMap(repoDir);
              return runUp({ build: opts.build }, upDepsOf(repoDir, env, print));
            },
          }),
        );
      },
    );

  program
    .command('setup')
    .description(summaryOf('setup'))
    .addOption(
      new Option(
        '--mode <mode>',
        'how Claude reaches this vault: local (stdio, no Docker) or tunnel (Docker + Cloudflare)',
      ).choices(['local', 'tunnel']),
    )
    .option('--vault <path>', 'absolute path to your Obsidian vault')
    .option('--tunnel-token <token>', 'Cloudflare tunnel token (stable URL, tunnel mode only)')
    .option(
      '--public-url <url>',
      'public https URL for the Cloudflare tunnel (with --tunnel-token)',
    )
    .option('--force', 'overwrite values that are already set')
    .option('--show-secret', 'print the owner secret instead of masking it')
    .action(async (opts: Record<string, unknown>) => {
      try {
        await runSetup(
          {
            mode: opts.mode as SetupMode | undefined,
            vault: opts.vault as string | undefined,
            tunnelToken: opts.tunnelToken as string | undefined,
            publicUrl: opts.publicUrl as string | undefined,
            force: opts.force as boolean | undefined,
            showSecret: opts.showSecret as boolean | undefined,
          },
          buildSetupDeps(repoDir),
        );
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
      }
    });

  program
    .command('doctor')
    .description(summaryOf('doctor'))
    .action(async () => {
      await runAction(async () => {
        const env = await loadEnvMapOrNull(repoDir);
        return runDoctor({
          probe: createSystemProbe(),
          env,
          vaultCtx: createVaultCtx(repoDir),
          print: (line) => console.log(line),
          locateRipgrep: doctorRipgrep,
          ripgrepFetch: doctorRipgrepFetch,
        });
      });
    });

  program
    .command('up')
    .description(summaryOf('up'))
    .option('--build', 'build the image locally instead of pulling the prebuilt one')
    .option('--no-build', 'never build: pull the prebuilt image, or reuse the last local build')
    .action(async (opts: { build?: boolean }) => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runUp(
          { build: opts.build },
          upDepsOf(repoDir, env, (line) => console.log(line)),
        );
      });
    });

  program
    .command('url')
    .description(summaryOf('url'))
    .action(async () => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runUrl(urlDepsOf(env, (line) => console.log(line)));
      });
    });

  program
    .command('status')
    .description(summaryOf('status'))
    .action(async () => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runStatus(statusDepsOf(repoDir, env, (line) => console.log(line)));
      });
    });

  program
    .command('down')
    .description(summaryOf('down'))
    .action(async () => {
      await runAction(() =>
        runDown({ compose: createComposeRunner(repoDir), print: (line) => console.log(line) }),
      );
    });

  program
    .command('logs')
    .description(summaryOf('logs'))
    .argument('[service]', 'service to follow (app or tunnel); omit for all')
    .action(async (service?: string) => {
      await runAction(() => runLogs({ service }, { compose: createComposeRunner(repoDir) }));
    });

  program
    .command('stdio')
    .description(summaryOf('stdio'))
    .option('--vault <path>', 'absolute path to your Obsidian vault (overrides VAULT_PATH)')
    .option(
      '--read-only',
      'expose only the read-only tools (overrides VAULT_READ_ONLY); no --read-only=false — leave the flag out to use the env or its default',
    )
    .action(async (opts: { vault?: string; readOnly?: boolean }) => {
      // No Docker, no tunnel, no OAuth: runStdioServer manages its own exit code (0 on a clean
      // shutdown, 1 on a config/vault error or a failed one) — unlike every other command here,
      // it never returns a number for runAction to translate into process.exitCode.
      // The install's .env carries the vault settings the owner already chose (time zone, daily
      // notes); without it a daily note lands at the vault root instead of its folder.
      // A source checkout without ripgrep fetches the pinned release once, before the server
      // starts (stderr only; a failure never stops the server). A dynamic import: the Docker image
      // and the bundle never reach it.
      const { tryEnsureHostRipgrep } = await import('./ripgrep-fetch.ts');
      await tryEnsureHostRipgrep({
        vendorDir: checkoutVendorDir,
        env: process.env,
        now: Date.now,
        warn: (line) => process.stderr.write(`${line}\n`),
      });
      await runStdioServer({
        vaultOverride: opts.vault,
        readOnlyOverride: opts.readOnly,
        env: stdioEnv(await loadEnvMapOrNull(repoDir), process.env),
      });
    });

  program
    .command('revoke-all')
    .description(summaryOf('revoke-all'))
    .option(
      '--reset',
      'reset the auth state file (also clears clients/pending) instead of revoking in place',
    )
    .option('--yes', 'skip the confirmation prompt')
    .action(async (opts: { reset?: boolean; yes?: boolean }) => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runRevokeAll(
          { reset: opts.reset },
          {
            stateFile: stateFileOf(env),
            print: (line) => console.log(line),
            confirm: opts.yes
              ? async () => true
              : (question) => confirm({ message: question, default: false }),
          },
        );
      });
    });

  program
    .command('update')
    .description(summaryOf('update'))
    .action(async () => {
      await runAction(() =>
        runUpdate({
          exec: createSystemProbe().exec,
          cwd: repoDir,
          run: createProcessRunner(repoDir),
          print: (line) => console.log(line),
        }),
      );
    });

  const secret = program.command('secret').description(summaryOf('secret'));

  secret
    .command('show')
    .description('Print the current OWNER_SECRET')
    .action(async () => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runSecretShow({ env, print: (line) => console.log(line) });
      });
    });

  secret
    .command('rotate')
    .description('Generate a new OWNER_SECRET (the app must be restarted to pick it up)')
    .action(async () => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runSecretRotate({
          envPath: path.join(repoDir, '.env'),
          stateFile: stateFileOf(env),
          readFile: async (p) => (await readFile(p)) ?? '',
          writeFile,
          randomSecret: () => randomBytes(32).toString('base64url'),
          print: (line) => console.log(line),
          confirm: (question) => confirm({ message: question, default: false }),
        });
      });
    });

  const vault = program.command('vault').description(summaryOf('vault'));

  vault
    .command('show')
    .description('Print the vault path this instance is configured for')
    .action(async () => {
      await runAction(async () => {
        const env = await loadEnvMap(repoDir);
        return runVaultShow({ env, print: (line) => console.log(line) });
      });
    });

  vault
    .command('set')
    .description(
      'Switch to another vault: rewrites VAULT_PATH, carries the auth state over, restarts if running',
    )
    .argument('<path>', 'absolute path to the Obsidian vault to switch to')
    .action(async (vaultPath: string) => {
      await runAction(async () => {
        const compose = createComposeRunner(repoDir);
        const print = (line: string): void => console.log(line);
        return runVaultSet(
          { path: vaultPath },
          {
            envPath: path.join(repoDir, '.env'),
            vaultCtx: createVaultCtx(repoDir),
            compose,
            readFile,
            writeFile,
            print,
            down: () => runDown({ compose, print }),
            // Re-read .env: `up` must see the VAULT_PATH just written, not the one loaded before.
            up: async () => {
              const env = await loadEnvMap(repoDir);
              return runUp({}, upDepsOf(repoDir, env, print, compose));
            },
          },
        );
      });
    });

  // The grouped catalog appended by `addHelpText('after', …)` is the command
  // list; commander's built-in "Commands:" block printed the same names
  // and summaries directly above it, so `--help` listed everything twice.
  // Hiding it here — AFTER every `.command()` call — matters: commander copies
  // the help configuration into each subcommand as it is created, so doing this
  // earlier would blank out `brainstem help secret`'s show/rotate list too.
  // `help <command>` is unaffected either way: it resolves through
  // `_findCommand`, not through `visibleCommands`.
  program.configureHelp({ visibleCommands: () => [] });

  return program;
}

const isMain = isMainModule(import.meta.url);
if (isMain) {
  const program = buildProgram();
  if (process.argv.length <= 2) {
    program.outputHelp();
    process.exit(0);
  }
  await program.parseAsync(process.argv);
}
