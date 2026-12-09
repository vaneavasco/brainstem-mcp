import path from 'node:path';
import { locateRipgrep, type RipgrepProbe } from '../../src/storage/ripgrep-locate.ts';
import { STDIO_ENTRY } from './stdio-entry.ts';

const REPO_VENDOR_DIR = path.resolve(import.meta.dirname, '..', '..', 'vendor', 'ripgrep');

/** Absolute path of a real ripgrep for tests: <repo>/vendor/ripgrep first, then PATH; null if none. */
export const TEST_RIPGREP: string | null =
  (await locateRipgrep({ vendorDir: REPO_VENDOR_DIR })).location?.path ?? null;

/** What the stdio entry under test (STDIO_ENTRY) will find: the vendor folder next to that entry. */
export const STDIO_RIPGREP: RipgrepProbe = await locateRipgrep({
  vendorDir: path.join(path.dirname(STDIO_ENTRY), '..', 'vendor', 'ripgrep'),
});

if (process.env.BRAINSTEM_REQUIRE_RIPGREP === '1' && TEST_RIPGREP === null) {
  throw new Error(
    'BRAINSTEM_REQUIRE_RIPGREP=1 but no runnable ripgrep was found: run "npm run vendor:ripgrep -- --host"',
  );
}
