// A folder (or the vault folder itself) swapped for a link to a folder outside the vault while the
// server runs: nothing behind the link may become an index entry or part of a tool result. The
// test runs on the real runtime and tools, with the watcher only as the adapter hands it out.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WATCH_RESUMED_CODE } from '../../src/storage/folder-watch.ts';
import { LocalFSAdapter } from '../../src/storage/local-fs.ts';
import { createLocalRuntime } from '../../src/vault/runtime.ts';
import { proveWatching, skipWithoutFreeWatches } from '../helpers/watch-ready.ts';
import { type Harness, startHarness, text } from '../tools/harness.ts';

const FIELD = 'leaked_field';
const VALUE = 'leaked_value_x1';
const MARKER = 'LEAKMARK_q7x';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let root: string;
let outside: string;
/** The folder outside the vault that a link points at. */
let beyond: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-swap-vault-')));
  outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-swap-out-')));
  beyond = path.join(outside, 'beyond');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

async function put(base: string, rel: string, content: string | Uint8Array): Promise<void> {
  const file = path.join(base, ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

const own = (origin: string): string => `---\norigin: ${origin}\n---\n${origin} note\n`;
const secret = (origin: string): string =>
  `---\norigin: ${origin}\n${FIELD}: ${VALUE}\n---\n${MARKER} [[target]]\n`;

/** The vault's own notes, and the folder outside the vault (a note carrying a field, a marker and
 *  a link to a vault note; a note named like one of the vault's; an attachment; the same one
 *  level down). */
async function fixture(): Promise<void> {
  await put(root, 'target.md', '# Target\n');
  await put(root, 'hub.md', '[[target]]\n');
  for (const dir of ['b', 'a', 'a/b']) {
    await put(root, `${dir}/n0.md`, own('vault'));
    await put(root, `${dir}/n1.md`, own('vault'));
  }
  for (const dir of ['', 'b/']) {
    await put(beyond, `${dir}secret.md`, secret('outside'));
    await put(beyond, `${dir}n0.md`, secret('outside'));
    await put(beyond, `${dir}pic.png`, PNG);
  }
}

/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const link = (target: string, at: string): Promise<void> => fs.symlink(target, at, 'junction');

/** A folder rename, retried a few times: on Windows a handle the watcher holds open at that
 *  instant makes it fail with EPERM, EBUSY or EACCES for a moment. */
async function renameFolder(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

async function removeLink(at: string): Promise<void> {
  if (process.platform === 'win32') await fs.rmdir(at);
  else await fs.unlink(at);
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function modes(): { mode: 'polling' | 'events' }[] {
  return [{ mode: 'polling' }, { mode: 'events' }];
}

describe.each(modes())('a folder swapped for a link ($mode watcher)', ({ mode }) => {
  let h: Harness;

  /** Every look the test takes at the index: nothing from behind the link is in it, and a name
   *  that exists on both sides holds the vault's own values. */
  function look(): void {
    for (const entry of h.runtime.index.all()) {
      expect(entry.path, 'a note named like the outside one').not.toMatch(/secret\.md$/);
      expect(entry.frontmatter[FIELD], `${entry.path} carries an outside field`).toBeUndefined();
      if (entry.path.endsWith('n0.md')) {
        expect(entry.frontmatter.origin, `${entry.path} holds outside values`).toBe('vault');
      }
    }
    for (const asset of h.runtime.index.assets()) {
      expect(asset, 'an attachment from behind the link').not.toMatch(/pic\.png$/);
    }
  }

  async function waitLooking(cond: () => boolean, what: string): Promise<void> {
    await waitFor(() => {
      look();
      return cond();
    }, what);
  }

  /** What the tools say about the outside folder: nothing. */
  async function expectNothingFromBeyond(prefix: string, vaultKey: string): Promise<void> {
    // The answer's data, without the argument a tool echoes back (a search names its own query).
    const none = (what: string, result: Awaited<ReturnType<Harness['call']>>): void => {
      const data = (result.structuredContent ?? {}) as Record<string, unknown>;
      const json = JSON.stringify({ ...data, query: undefined });
      for (const leak of [VALUE, MARKER, 'secret.md']) {
        expect(json, `${what} shows ${leak}`).not.toContain(leak);
      }
    };
    for (const entry of h.runtime.index.all()) {
      expect(entry.path.startsWith(prefix), `index entry ${entry.path}`).toBe(false);
    }
    expect(h.runtime.index.get(vaultKey)).toBeUndefined();
    const query = await h.call('vault_query', {
      where: [{ field: FIELD, op: 'eq', value: VALUE }],
    });
    expect(query.isError, text(query)).not.toBe(true);
    none('vault_query', query);
    const hits = await h.call('vault_search_frontmatter', { field: FIELD, equals: VALUE });
    expect(hits.isError, text(hits)).not.toBe(true);
    none('vault_search_frontmatter', hits);
    expect((hits.structuredContent as { hits: unknown[] }).hits).toHaveLength(0);
    const search = await h.call('vault_search', { query: MARKER });
    expect(search.isError, text(search)).not.toBe(true);
    none('vault_search', search);
    const links = await h.call('vault_links', { path: 'target.md' });
    expect(links.isError, text(links)).not.toBe(true);
    none('vault_links', links);
    // a path through the link is refused (the adapter resolves where it really leads)
    const read = await h.call('vault_read', { path: `${prefix}secret.md` });
    expect(read.isError, 'vault_read through the link').toBe(true);
    expect(text(read)).toContain('INVALID_PATH');
    for (const leak of [VALUE, MARKER]) expect(text(read)).not.toContain(leak);
  }

  /** `refused`: what to do when the system refuses to move the folder aside at all (after the
   *  retries); without it, that refusal fails the test. */
  async function swapped(
    folder: string,
    vaultKeys: string[],
    probe: string,
    refused?: (error: unknown) => void,
  ): Promise<void> {
    const at = path.join(root, ...folder.split('/'));
    const aside = path.join(outside, `${folder.replace(/\//g, '_')}-real`);
    try {
      await renameFolder(at, aside);
    } catch (error) {
      refused?.(error);
      throw error;
    }
    await link(beyond, at);
    let restored = false;
    try {
      await waitLooking(
        () => vaultKeys.every((k) => h.runtime.index.get(k) === undefined),
        'the watcher to see the link',
      );
      await expectNothingFromBeyond(`${folder}/`, probe);
      look();
      await removeLink(at);
      await renameFolder(aside, at);
      restored = true;
      await waitLooking(
        () => vaultKeys.every((k) => h.runtime.index.get(k) !== undefined),
        'the vault’s own notes to be back',
      );
      for (const k of vaultKeys) {
        expect(h.runtime.index.get(k)?.frontmatter.origin, k).toBe('vault');
      }
      look();
    } finally {
      if (!restored) {
        await removeLink(at).catch(() => {});
        await renameFolder(aside, at).catch(() => {});
      }
    }
  }

  async function withHarness(
    ctx: Parameters<typeof skipWithoutFreeWatches>[0],
    run: () => Promise<void>,
  ): Promise<void> {
    await fixture();
    h = await startHarness(undefined, null, root, {
      ...(mode === 'polling' ? { watchPollMs: 60 } : {}),
      // the timed reconcile as the real server runs it (it lists through the adapter, which
      // never walks into a link): a native event that is late or missing cannot fail the test
      reconcileMs: 1_000,
    });
    try {
      await h.runtime.adapter.watchReady?.();
      if (mode === 'events') {
        skipWithoutFreeWatches(ctx, h.runtime.adapter.watchStats?.());
        await proveWatching({
          write: (name) => fs.writeFile(path.join(root, name), '# canary\n'),
          seen: (name) => h.runtime.index.get(name) !== undefined,
          stats: () => h.runtime.adapter.watchStats?.(),
          probeMs: 250,
          totalMs: 10_000,
        });
      }
      await waitFor(() => h.runtime.index.reconciledAt !== null, 'the first pass');
      look();
      await run();
    } finally {
      await h.close();
    }
  }

  it('a sub-folder swapped for a link and left there: nothing from behind it', async (ctx) => {
    await withHarness(ctx, () => swapped('b', ['b/n0.md', 'b/n1.md'], 'b/n0.md'));
  });

  it('the same one level up: a/b behind a swapped a', async (ctx) => {
    // On Windows, with OS events, the watcher holds a directory handle open on a/b, and Windows
    // refuses to rename a folder while a handle is open on a folder below it (EPERM, which the
    // retries cannot outlast: the handle stays open). Then the swap cannot be made at all, and
    // the test skips itself, saying so; the polling variant next to it (no handles) makes the
    // same swap on Windows. Any other error, or the same one elsewhere, fails the test; if a
    // later Windows allows the rename, the test simply runs.
    const refused = (error: unknown) => {
      if (
        process.platform === 'win32' &&
        mode === 'events' &&
        (error as { code?: string }).code === 'EPERM'
      ) {
        ctx.skip(
          'Windows refuses to rename a while a watch is open on a/b below it (EPERM); the polling variant covers this swap',
        );
      }
    };
    await withHarness(ctx, () =>
      swapped('a', ['a/n0.md', 'a/b/n0.md', 'a/b/n1.md'], 'a/b/n0.md', refused),
    );
  });
});

describe('the vault folder itself replaced by a link while the server runs', () => {
  it('is lost once, emits nothing from behind the link, and is whole again', async () => {
    await fixture();
    const adapter = await LocalFSAdapter.create(root, { ripgrepPath: null, watchPollMs: 60 });
    const events: string[] = [];
    const reports: string[] = [];
    const stop = adapter.watch?.(
      (e) => events.push(`${e.type} ${e.path}`),
      (error) => reports.push((error as { code?: string }).code ?? 'unknown'),
    );
    const runtime = await createLocalRuntime({
      vaultPath: root,
      ripgrepPath: null,
      watchPollMs: 60,
      reconcileMs: 0,
    });
    const aside = path.join(outside, 'vault-real');
    let restored = false;
    try {
      await adapter.watchReady?.();
      await waitFor(() => runtime.index.reconciledAt !== null, 'the first pass', 5000);
      expect(runtime.index.get('b/n0.md')).toBeDefined();
      events.length = 0;

      await renameFolder(root, aside);
      await link(beyond, root);
      await waitFor(() => reports.length >= 1, 'the loss to be reported');
      // The loss is one report however many passes see it: look at the next ten passes.
      const passes = reports.length;
      await new Promise((r) => setTimeout(r, 10 * 60));
      expect(reports.length, 'reports while the vault path stays a link').toBe(passes);
      expect(reports).toHaveLength(1);

      // nothing from behind the link: no event, no index entry, no answer of the adapter
      expect(events.filter((e) => /secret|pic\.png|beyond/.test(e))).toEqual([]);
      for (const entry of runtime.index.all()) {
        expect(entry.frontmatter[FIELD], `${entry.path} carries an outside field`).toBeUndefined();
      }
      await expect(adapter.read('secret.md')).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await runtime.index.reconcile(runtime.adapter).catch(() => undefined);
      for (const entry of runtime.index.all()) {
        expect(entry.path).not.toMatch(/secret\.md$/);
      }

      await removeLink(root);
      await renameFolder(aside, root);
      restored = true;
      // the watcher is watching the folder again: a note made now reaches the index
      await put(root, 'b/after.md', own('vault'));
      await waitFor(() => runtime.index.get('b/after.md') !== undefined, 'the watcher to resume');
      await runtime.index.reconcile(runtime.adapter);
      // The pass that found it again reports one resume, at its end.
      const resumes = () => reports.filter((c) => c === WATCH_RESUMED_CODE).length;
      await waitFor(() => resumes() >= 1, 'the resume to be reported');
      expect(resumes(), 'resume reports').toBe(1);
      expect(events.filter((e) => /secret|pic\.png|beyond/.test(e))).toEqual([]);
      for (const key of ['b/n0.md', 'a/b/n1.md', 'target.md']) {
        expect(runtime.index.get(key), key).toBeDefined();
      }
      for (const entry of runtime.index.all()) {
        expect(entry.frontmatter[FIELD]).toBeUndefined();
      }
    } finally {
      stop?.();
      await runtime.close();
      if (!restored) {
        await removeLink(root).catch(() => {});
        await renameFolder(aside, root).catch(() => {});
      }
    }
  });
});
