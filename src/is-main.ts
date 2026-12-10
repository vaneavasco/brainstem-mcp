import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * True when the module whose `import.meta.url` is given is the program Node was started with.
 *
 * Node resolves the main module to its real path, so `import.meta.url` is the real location while
 * `process.argv[1]` keeps the spelling that was typed. When a folder in that path is a symlink the
 * two differ, and a plain comparison says "not main": the process would exit 0 having done nothing.
 * So the literal spelling is tried first (anything that starts today keeps starting), then its
 * real path, as Node's own loader resolves it.
 */
export function isMainModule(
  importMetaUrl: string,
  argv1: string | undefined = process.argv[1],
  realpath: (p: string) => string = realpathSync,
): boolean {
  if (argv1 === undefined) return false;
  if (pathToFileURL(argv1).href === importMetaUrl) return true;
  try {
    return pathToFileURL(realpath(path.resolve(argv1))).href === importMetaUrl;
  } catch {
    return false;
  }
}
