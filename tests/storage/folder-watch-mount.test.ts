import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FolderWatcher } from '../../src/storage/folder-watch.ts';
import { testView } from '../../src/storage/folder-watch-testing.ts';
import type { ChangeEvent } from '../../src/storage/types.ts';

/**
 * A vault on a drive that is unmounted and mounted again, with real mounts: what inotify(7) says
 * under "Limitations and caveats" ("If a filesystem is mounted on top of a monitored directory,
 * no event is generated ..."), run once for real. Linux only, and only with
 * `BRAINSTEM_MOUNT_TEST=1` (CI's Linux `verify` job, which has `sudo` without a password); it
 * skips itself everywhere else. The watcher runs in events mode with an hour-long retry period,
 * so nothing but the test's own calls drives it.
 */
const enabled = process.platform === 'linux' && process.env.BRAINSTEM_MOUNT_TEST === '1';
const HOUR = 3_600_000;

const sudo = (...args: string[]) => execFileSync('sudo', ['-n', ...args], { stdio: 'pipe' });

async function waitUntil(cond: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

describe.skipIf(!enabled)('a vault folder that is a mount point (Linux, real mounts)', () => {
  it('unmounted: the notes go; mounted again: no event, and the vault path check finds it', async () => {
    const mnt = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mount-vault-')));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const mount = () =>
      sudo('mount', '-t', 'tmpfs', '-o', `uid=${uid},gid=${gid},mode=700`, 'tmpfs', mnt);
    const unmountAll = () => {
      for (let i = 0; i < 5; i++) {
        try {
          sudo('umount', mnt);
        } catch {
          return; // not mounted (any more)
        }
      }
    };
    const events: ChangeEvent[] = [];
    const errors: unknown[] = [];
    const notes: string[] = [];
    const said = () => errors.map((e) => (e as NodeJS.ErrnoException).code ?? (e as Error).message);
    const seen = (type: ChangeEvent['type'], rel: string) =>
      events.some((e) => e.type === type && e.path === rel);
    let watcher: FolderWatcher | undefined;
    try {
      // 1. A drive mounted at the vault path, with notes; the watcher starts on it.
      mount();
      await fs.writeFile(path.join(mnt, 'a.md'), 'a');
      await fs.writeFile(path.join(mnt, 'b.md'), 'b');
      watcher = new FolderWatcher({
        root: mnt,
        retryMs: HOUR,
        firstRetryMs: HOUR,
        onChange: (e) => events.push(e),
        onError: (e) => errors.push(e),
      });
      await watcher.ready;
      expect(watcher.stats()).toEqual({ mode: 'events', folders: 1, failed: 0 });
      const view = testView(watcher);

      // 2. Unmounted: the empty folder underneath shows. The notes must be reported deleted,
      // through the kernel's events or, failing those, the vault path check.
      sudo('umount', mnt);
      const byKernel = await waitUntil(
        () => seen('delete', 'a.md') && seen('delete', 'b.md'),
        3_000,
      );
      if (!byKernel) {
        view.firePathCheck();
        await watcher.whenIdle();
      }
      notes.push(`unmount noticed by ${byKernel ? "the kernel's events" : 'the vault path check'}`);
      await watcher.whenIdle();
      expect(seen('delete', 'a.md') && seen('delete', 'b.md')).toBe(true);

      // 3. A new drive mounted on the same path, a note written into it: no event at all.
      const before = { events: events.length, errors: errors.length };
      mount();
      await fs.writeFile(path.join(mnt, 'c.md'), 'c');
      await new Promise((r) => setTimeout(r, 1_000)); // bounded: what must NOT arrive
      await watcher.whenIdle();
      notes.push(`after the mount: ${events.length - before.events} event(s)`);
      expect(events.slice(before.events)).toEqual([]);
      expect(errors.slice(before.errors)).toEqual([]);

      // 4. The vault path check finds another folder there: the note is reported created, and a
      // later write in the mounted folder arrives as an event.
      view.firePathCheck();
      await watcher.whenIdle();
      expect(seen('create', 'c.md')).toBe(true);
      await fs.writeFile(path.join(mnt, 'd.md'), 'd');
      expect(await waitUntil(() => seen('create', 'd.md'), 5_000)).toBe(true);
    } catch (error) {
      console.error(
        `mount test: ${notes.join('; ')}\nevents: ${JSON.stringify(events)}\nreported: ${JSON.stringify(said())}\nstats: ${JSON.stringify(watcher?.stats())}`,
      );
      throw error;
    } finally {
      watcher?.close();
      unmountAll();
      await fs.rm(mnt, { recursive: true, force: true });
      console.log(`mount test: ${notes.join('; ')}`);
    }
  }, 30_000);
});
