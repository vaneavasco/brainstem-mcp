import { randomBytes } from 'node:crypto';
import { type BigIntStats, promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  type ClientRecord,
  type CodeExchangeResult,
  type CodeGrant,
  type CodeRecord,
  type PendingRecord,
  type RefreshRotateResult,
  StoreCorruptError,
  type TokenRecord,
  type TokenStore,
  type TokenWrite,
} from './types.ts';

const Client = z
  .object({
    clientId: z.string(),
    clientName: z.string(),
    redirectUris: z.array(z.string()),
    fetchedAt: z.number(),
    expiresAt: z.number(),
    negative: z.literal(true).optional(),
  })
  .strict();

const Pending = z
  .object({
    id: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    redirectUri: z.string(),
    codeChallenge: z.string(),
    resource: z.string(),
    scope: z.string(),
    state: z.string(),
    nonce: z.string(),
    expiresAt: z.number(),
    loopbackOnly: z.boolean(),
  })
  .strict();

const Code = z
  .object({
    pendingId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    redirectUri: z.string(),
    codeChallenge: z.string(),
    resource: z.string(),
    scope: z.string(),
    expiresAt: z.number(),
    usedAt: z.number().optional(),
  })
  .strict();

const Token = z
  .object({
    kind: z.enum(['access', 'refresh']),
    familyId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    resource: z.string(),
    scope: z.string(),
    expiresAt: z.number(),
    rotatedAt: z.number().optional(),
    revokedAt: z.number().optional(),
    lastUsedAt: z.number().optional(),
  })
  .strict();

const Doc = z
  .object({
    version: z.literal(1),
    clients: z.record(z.string(), Client),
    pending: z.record(z.string(), Pending),
    codes: z.record(z.string(), Code),
    tokens: z.record(z.string(), Token),
  })
  .strict();

type Doc = z.infer<typeof Doc>;

const EMPTY: Doc = { version: 1, clients: {}, pending: {}, codes: {}, tokens: {} };

/**
 * Cap on live pending authorizations. Unauthenticated `/oauth/authorize` hits
 * create one row each, so without a cap a bored scanner grows the file the
 * vault has to sync. 16 is far above any real interleaving of consent flows
 * (one human, one browser) and far below anything that matters on disk.
 */
const MAX_PENDING = 16;

/** Identity of the file's content: the temp file's inode travels with the rename, so a write by
 *  another process changes it even when it keeps the size and the modification time. */
interface Stamp {
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
}

const NO_FILE: Stamp = { ino: 0n, mtimeNs: 0n, size: -1n };

const sameStamp = (a: Stamp, b: Stamp): boolean =>
  a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size;

const stampOf = (st: { ino: bigint; mtimeNs: bigint; size: bigint }): Stamp => ({
  ino: st.ino,
  mtimeNs: st.mtimeNs,
  size: st.size,
});

/** Revokes every live token of `familyId`; returns how many this call newly revoked. */
function revokeFamilyIn(doc: Doc, familyId: string, now: number): number {
  let count = 0;
  for (const rec of Object.values(doc.tokens)) {
    if (rec.familyId === familyId && rec.revokedAt === undefined) {
      rec.revokedAt = now;
      count++;
    }
  }
  return count;
}

function serialize(doc: Doc): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function storeWrites(doc: Doc, writes: TokenWrite[]): void {
  for (const w of writes) doc.tokens[w.hash] = { ...w.record };
}

/**
 * Single-user OAuth state persisted as one JSON file inside the vault
 * (`<vault>/_brainstem/state.json`).
 *
 * Every read and every write runs through ONE promise queue, so the in-memory document is only
 * ever touched by one step at a time and a read can never replace the document under a write
 * (a read used to reload the file outside the queue and could undo the write queued after it).
 * Each step re-`stat`s the file first (inode, modification time, size) so an external rewrite
 * (Obsidian Sync, Syncthing, another process) is picked up instead of silently overwritten. The
 * guarantee is per instance and the server opens exactly one (`src/main.ts`); a write by another
 * process (`./brainstem revoke-all`, a sync client) is noticed at the next step, and one that
 * lands between a step's reload and its rename can still be overwritten (a documented limit).
 * Every OAuth decision that reads and then writes is a single method of this class.
 */
export class FileTokenStore implements TokenStore {
  private readonly filePath: string;
  private doc: Doc;
  private stamp: Stamp;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(filePath: string, doc: Doc, stamp: Stamp) {
    this.filePath = filePath;
    this.doc = doc;
    this.stamp = stamp;
  }

  static async open(filePath: string): Promise<FileTokenStore> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    // Stat first, then read (as `reloadIfChanged` does): a replacement landing between the two
    // then pairs newer content with an older stamp, and the next step reloads it.
    let text: string | null = null;
    let st: BigIntStats | null = null;
    try {
      st = await fs.stat(filePath, { bigint: true });
      text = await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (text === null || st === null) {
      const stamp = await writeAtomic(filePath, EMPTY);
      return new FileTokenStore(filePath, structuredClone(EMPTY), stamp);
    }
    const doc = parseDoc(filePath, text);
    return new FileTokenStore(filePath, doc, stampOf(st));
  }

  private async reloadIfChanged(): Promise<void> {
    let st: BigIntStats;
    try {
      st = await fs.stat(this.filePath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // The file is gone (`revoke-all --reset` on an older build, a sync
        // client, a manual `rm`). Drop the in-memory document instead of
        // treating "can't stat" as "unchanged": otherwise the next write —
        // a `lastUsedAt` bump is enough — recreates the file with every
        // token the removal was meant to destroy. Silent by design: the
        // owner asked for this, and getToken() is on the hot path.
        this.doc = structuredClone(EMPTY);
        this.stamp = NO_FILE;
      }
      // Any other stat failure (EACCES, EIO) is transient as far as we know —
      // keep serving what we have rather than throwing away live tokens.
      return;
    }
    const seen = stampOf(st);
    if (!sameStamp(seen, this.stamp)) {
      this.doc = parseDoc(this.filePath, await fs.readFile(this.filePath, 'utf8'));
      this.stamp = seen;
    }
  }

  /** Appends `run` to the one queue; a rejected step does not stop the ones behind it. */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** A read: reloads if the file changed, then answers a copy of what `fn` picks. */
  private read<T>(fn: (doc: Doc) => T): Promise<T> {
    return this.enqueue(async () => {
      await this.reloadIfChanged();
      return structuredClone(fn(this.doc));
    });
  }

  private mutate<T>(fn: (doc: Doc) => T): Promise<T> {
    return this.enqueue(async () => {
      await this.reloadIfChanged();
      const snapshot = structuredClone(this.doc);
      const before = serialize(this.doc);
      try {
        const result = fn(this.doc);
        // Write only when the document changed: a request that changes nothing (an unknown
        // refresh token, a sweep of nothing) must not rewrite the synced file, and must still
        // answer when the disk is read-only or full. After the rename inside writeAtomic
        // nothing here can throw.
        if (serialize(this.doc) !== before) {
          this.stamp = await writeAtomic(this.filePath, this.doc);
        }
        return result;
      } catch (err) {
        // The mutation was applied to `this.doc` in place but never (successfully)
        // persisted — roll back so a failed write can't silently ride along with
        // the next successful one.
        this.doc = snapshot;
        throw err;
      }
    });
  }

  getClient(clientId: string): Promise<ClientRecord | undefined> {
    return this.read((doc) => doc.clients[clientId]);
  }

  putClient(rec: ClientRecord): Promise<void> {
    return this.mutate((doc) => {
      doc.clients[rec.clientId] = rec;
    });
  }

  putPending(rec: PendingRecord): Promise<void> {
    return this.mutate((doc) => {
      doc.pending[rec.id] = rec;
      const ids = Object.keys(doc.pending);
      if (ids.length <= MAX_PENDING) return;
      // Every pending row is created with the same TTL, so ordering by
      // `expiresAt` is ordering by creation time: the oldest requests — the
      // ones a real consent flow has long since abandoned — go first.
      ids.sort((a, b) => (doc.pending[a]?.expiresAt ?? 0) - (doc.pending[b]?.expiresAt ?? 0));
      for (const id of ids.slice(0, ids.length - MAX_PENDING)) delete doc.pending[id];
    });
  }

  getPending(id: string): Promise<PendingRecord | undefined> {
    return this.read((doc) => doc.pending[id]);
  }

  deletePending(id: string): Promise<void> {
    return this.mutate((doc) => {
      delete doc.pending[id];
    });
  }

  /** Seeds a store (tests, tooling). Not on `TokenStore`: no handler can reach it. */
  putCode(hash: string, rec: CodeRecord): Promise<void> {
    return this.mutate((doc) => {
      doc.codes[hash] = rec;
    });
  }

  /** Seeds a store (tests, tooling). Not on `TokenStore`: no handler can reach it. */
  putToken(hash: string, rec: TokenRecord): Promise<void> {
    return this.mutate((doc) => {
      doc.tokens[hash] = rec;
    });
  }

  issueCode(pendingId: string, codeHash: string, rec: CodeRecord): Promise<boolean> {
    return this.mutate((doc) => {
      if (!doc.pending[pendingId]) return false;
      delete doc.pending[pendingId];
      doc.codes[codeHash] = rec;
      return true;
    });
  }

  exchangeCode(
    hash: string,
    now: number,
    familyId: string,
    grant: CodeGrant,
  ): Promise<CodeExchangeResult> {
    return this.mutate((doc): CodeExchangeResult => {
      const rec = doc.codes[hash];
      if (!rec || rec.expiresAt <= now) return { status: 'invalid' };
      if (rec.usedAt !== undefined) {
        if (!grant.bound({ ...rec })) return { status: 'invalid' };
        return { status: 'reused', revoked: revokeFamilyIn(doc, familyId, now) };
      }
      rec.usedAt = now;
      if (!grant.bound({ ...rec })) return { status: 'invalid' };
      storeWrites(doc, grant.mint({ ...rec }));
      return { status: 'ok', record: { ...rec } };
    });
  }

  rotateRefresh(
    hash: string,
    clientId: string,
    now: number,
    graceMs: number,
    mint: (rec: TokenRecord) => TokenWrite[],
  ): Promise<RefreshRotateResult> {
    return this.mutate((doc): RefreshRotateResult => {
      const rec = doc.tokens[hash];
      if (!rec) return { status: 'unknown' };
      if (
        rec.kind !== 'refresh' ||
        rec.revokedAt !== undefined ||
        rec.expiresAt <= now ||
        rec.clientId !== clientId
      ) {
        return {
          status: 'rejected',
          familyId: rec.familyId,
          revoked: revokeFamilyIn(doc, rec.familyId, now),
        };
      }
      if (rec.rotatedAt !== undefined && now - rec.rotatedAt > graceMs) {
        return {
          status: 'reused',
          familyId: rec.familyId,
          revoked: revokeFamilyIn(doc, rec.familyId, now),
        };
      }
      // First rotation wins: a retry inside the grace window must not push the
      // grace deadline further out each time it's hit.
      if (rec.rotatedAt === undefined) rec.rotatedAt = now;
      storeWrites(doc, mint({ ...rec }));
      return { status: 'ok', record: { ...rec } };
    });
  }

  getToken(hash: string): Promise<TokenRecord | undefined> {
    return this.read((doc) => doc.tokens[hash]);
  }

  touchToken(hash: string, lastUsedAt: number): Promise<void> {
    return this.mutate((doc) => {
      const rec = doc.tokens[hash];
      if (rec) rec.lastUsedAt = lastUsedAt;
    });
  }

  /** Returns the number of tokens newly revoked by this call. */
  revokeFamily(familyId: string, now: number): Promise<number> {
    return this.mutate((doc) => revokeFamilyIn(doc, familyId, now));
  }

  /**
   * Returns the number of tokens that are in revoked state after the call
   * (already-revoked tokens are included; their `revokedAt` is never
   * overwritten). Also clears pending authorizations and codes.
   */
  revokeAll(now: number): Promise<number> {
    return this.mutate((doc) => {
      let count = 0;
      for (const rec of Object.values(doc.tokens)) {
        if (rec.revokedAt === undefined) rec.revokedAt = now;
        count++;
      }
      doc.codes = {};
      doc.pending = {};
      return count;
    });
  }

  sweepExpired(now: number): Promise<void> {
    return this.mutate((doc) => {
      for (const [k, v] of Object.entries(doc.pending)) {
        if (v.expiresAt <= now) delete doc.pending[k];
      }
      for (const [k, v] of Object.entries(doc.codes)) {
        if (v.expiresAt <= now) delete doc.codes[k];
      }
      for (const [k, v] of Object.entries(doc.tokens)) {
        if (v.expiresAt <= now) delete doc.tokens[k];
      }
      for (const [k, v] of Object.entries(doc.clients)) {
        if (v.negative && v.expiresAt <= now) delete doc.clients[k];
      }
    });
  }
}

export { StoreCorruptError };

/**
 * Atomically writes the empty v1 document to `filePath` (creating its parent
 * directory), which is how `revoke-all --reset` clears the auth state and how
 * a corrupt file is recovered. Deliberately a *write*, not an unlink: builds
 * before the missing-file check in `reloadIfChanged` kept their in-memory
 * document — and every token in it — when the file vanished, and a running app
 * otherwise notices a change through the file's stamp (inode, modification
 * time and size), which a write through the same tmp+rename path changes.
 */
export async function writeEmptyStateFile(filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeAtomic(filePath, EMPTY);
}

function parseDoc(filePath: string, text: string): Doc {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new StoreCorruptError(filePath, 'not valid JSON');
  }
  const parsed = Doc.safeParse(json);
  if (!parsed.success) {
    const version = (json as { version?: unknown } | null)?.version;
    const reason =
      typeof version === 'number' && version > 1
        ? `written by a newer version (${version})`
        : 'unexpected shape';
    throw new StoreCorruptError(filePath, reason);
  }
  return parsed.data;
}

/**
 * Writes `doc` to a temp file in the same folder and renames it over `filePath`. Returns the
 * stamp of what it wrote, taken from the temp file BEFORE the rename (the rename keeps the inode
 * and the modification time), so nothing after the rename can fail. A failed write or stat
 * removes the temp file (best effort) and rethrows.
 */
async function writeAtomic(filePath: string, doc: Doc): Promise<Stamp> {
  // Unique per write (pid + random suffix) so two FileTokenStore instances on
  // the same file — the running server and, e.g., a future `revoke-all` CLI —
  // can't race each other's rename with a shared `<file>.tmp` name.
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  let stamp: Stamp;
  try {
    await fs.writeFile(tmp, serialize(doc), { mode: 0o600 });
    stamp = stampOf(await fs.stat(tmp, { bigint: true }));
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return stamp;
}
