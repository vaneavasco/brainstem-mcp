/**
 * Proves a watcher delivers events: write a freshly named canary until `seen` reports it (a file
 * created before a watcher's first scan ends counts as already there and raises no event). The
 * failure carries `stats()` (the adapter's watchStats), so a machine without free OS watches says
 * `failed: 1` instead of looking like a logic bug.
 */
export async function proveWatching(opts: {
  write: (name: string) => Promise<unknown>;
  seen: (name: string) => boolean;
  stats: () => unknown;
  ext?: string;
  probeMs?: number;
  totalMs?: number;
}): Promise<void> {
  const { write, seen, stats, ext = '.md', probeMs = 500, totalMs = 5_000 } = opts;
  const deadline = Date.now() + totalMs;
  for (let i = 0; Date.now() < deadline; i += 1) {
    const name = `canary-${i}${ext}`;
    await write(name);
    const probeEnd = Date.now() + probeMs;
    while (Date.now() < probeEnd && !seen(name)) await new Promise((r) => setTimeout(r, 25));
    if (seen(name)) return;
  }
  throw new Error(`the watcher never reported a new file; watchStats ${JSON.stringify(stats())}`);
}
