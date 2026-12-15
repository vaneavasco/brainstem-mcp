/**
 * The entry of an index worker thread (`src/vault/index-pool.ts`). It reads each chunk of note
 * paths through `LocalFSAdapter.forReading` — never a bare `fs` call, so the reserved folder,
 * hidden folders, links and short names are refused here exactly as on the main thread — and
 * answers with the entries `FrontmatterIndex.entryOf` derives. It sends no absolute path and no
 * error text it did not make itself: an unexpected failure is `{ type: 'error', id }`.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { LocalFSAdapter, type ReadSpec } from '../storage/local-fs.ts';
import { FrontmatterIndex } from './frontmatter-index.ts';
import type { ChunkRequest, WorkerMessage } from './index-pool.ts';

const port = parentPort;
if (port) {
  const send = (message: WorkerMessage): void => port.postMessage(message);
  let adapter: LocalFSAdapter | null = null;
  try {
    const spec = workerData as ReadSpec;
    if (typeof spec?.root !== 'string' || typeof spec.caseInsensitive !== 'boolean') {
      throw new TypeError('no read spec');
    }
    adapter = LocalFSAdapter.forReading(spec);
  } catch {
    send({ type: 'init-failed' });
  }
  const reader = adapter;
  if (reader) {
    port.on('message', (request: ChunkRequest) => {
      void (async () => {
        try {
          const { notes, missing, failed } = await reader.batchRead(request.paths);
          const entries = notes.map((note) => FrontmatterIndex.entryOf(note));
          send({ type: 'result', id: request.id, entries, missing, failed });
        } catch {
          // batchRead threw something that is not a note's own failure, or an entry could not be
          // cloned: the pool reads this chunk in its own thread, where the error surfaces as it
          // always has
          send({ type: 'error', id: request.id });
        }
      })();
    });
    send({ type: 'ready' });
  }
}
