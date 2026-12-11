import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomToken, sha256hex } from '../../src/auth/hash.ts';
import {
  FileTokenStore,
  StoreCorruptError,
  writeEmptyStateFile,
} from '../../src/auth/store/file-store.ts';
import type { CodeRecord, TokenRecord } from '../../src/auth/store/types.ts';

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brainstem-store-'));
  file = path.join(dir, '_brainstem', 'state.json');
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));

const tok = (over: Partial<TokenRecord> = {}): TokenRecord => ({
  kind: 'access',
  familyId: 'fam1',
  clientId: 'https://claude.ai/c',
  clientName: 'Claude',
  resource: 'https://b.example.com/mcp',
  scope: 'vault',
  expiresAt: 2_000,
  ...over,
});

const codeRec = (over: Partial<CodeRecord> = {}): CodeRecord => ({
  pendingId: 'p',
  clientId: 'https://claude.ai/c',
  clientName: 'Claude',
  redirectUri: 'http://localhost/callback',
  codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  resource: 'https://b.example.com/mcp',
  scope: 'vault',
  expiresAt: 5_000,
  ...over,
});

describe('hash helpers', () => {
  it('sha256hex is deterministic lowercase hex; randomToken is base64url of 32 bytes', () => {
    expect(sha256hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const t = randomToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('FileTokenStore', () => {
  it('creates the file on open and round-trips records atomically', async () => {
    const store = await FileTokenStore.open(file);
    await store.putToken(sha256hex('t1'), tok());
    expect(await store.getToken(sha256hex('t1'))).toMatchObject({
      kind: 'access',
      familyId: 'fam1',
    });
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as {
      version: number;
      tokens: Record<string, unknown>;
    };
    expect(raw.version).toBe(1);
    expect(Object.keys(raw.tokens)).toEqual([sha256hex('t1')]);
    expect(await fs.readdir(path.dirname(file))).toEqual(['state.json']); // no leftover .tmp
  });

  it('loses no revocation when reads run between back-to-back writes', async () => {
    for (let round = 0; round < 30; round++) {
      const f = path.join(dir, `round-${round}`, 'state.json');
      const store = await FileTokenStore.open(f);
      await store.putToken('t', tok({ familyId: 'fam', expiresAt: 9e15 }));
      let stop = false;
      const readers = Array.from({ length: 4 }, () =>
        (async () => {
          while (!stop) await store.getToken('t');
        })(),
      );
      for (let k = 0; k < 5; k++) void store.putToken(`o${k}`, tok({ familyId: 'o' }));
      await store.revokeFamily('fam', 1);
      for (let k = 0; k < 5; k++) await store.putToken(`p${k}`, tok({ familyId: 'o' }));
      stop = true;
      await Promise.all(readers);
      expect((await store.getToken('t'))?.revokedAt).toBe(1);
      expect((await (await FileTokenStore.open(f)).getToken('t'))?.revokedAt).toBe(1);
    }
  });

  it('a read held open mid-reload does not undo a write queued after it', async () => {
    // A second instance changes the file, so the first one's next read RELOADS it. That reload
    // is held open (its file read finishes late) while a write is queued behind it. Every call
    // the store makes on the file is counted while it runs, and the write's rename is held, so
    // "the write is blocked behind the read" and "the write got as far as its rename" are two
    // states the test can tell apart without a clock: the first has no file call in flight and
    // no rename held, the second has the rename held. The held read is released only after
    // that, so a read outside the queue ends up replacing the document between the write's
    // rename and its stamp.
    const store = await FileTokenStore.open(file);
    await store.putToken('seed', tok());
    const other = await FileTokenStore.open(file);
    await other.putToken('ext', tok());
    const real = {
      stat: fs.stat.bind(fs),
      writeFile: fs.writeFile.bind(fs),
      rename: fs.rename.bind(fs),
      readFile: fs.readFile.bind(fs),
    };
    let inFlight = 0;
    const counted = async <T>(run: () => Promise<T>): Promise<T> => {
      inFlight++;
      try {
        return await run();
      } finally {
        inFlight--;
      }
    };
    let readHeld = false;
    let readGate: (() => void) | undefined;
    let renameHeld = false;
    const renameGates: Array<() => void> = [];
    const releaseAll = (): void => {
      readGate?.();
      while (renameGates.length > 0) renameGates.shift()?.();
    };
    const spies = [
      vi
        .spyOn(fs, 'stat')
        .mockImplementation(((p: never, o: never) => counted(() => real.stat(p, o))) as never),
      vi
        .spyOn(fs, 'writeFile')
        .mockImplementation(((p: never, d: never, o: never) =>
          counted(() => real.writeFile(p, d, o))) as never),
      vi.spyOn(fs, 'readFile').mockImplementation((async (p: unknown, o?: unknown) => {
        const content = await counted(() => real.readFile(p as never, o as never));
        if (p === file && !readHeld) {
          readHeld = true;
          await new Promise<void>((resolve) => {
            readGate = resolve;
          });
        }
        return content;
      }) as never),
      vi.spyOn(fs, 'rename').mockImplementation((async (a: string, b: string) => {
        await counted(() => real.rename(a as never, b as never));
        if (b === file) {
          renameHeld = true;
          await new Promise<void>((resolve) => renameGates.push(resolve));
        }
      }) as never),
    ];
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    // At least one turn first (the queued write starts in a microtask), then until `cond`; the
    // wall-clock limit only bounds a failure, it never decides an outcome.
    const waitFor = async (cond: () => boolean, what: string): Promise<void> => {
      const end = Date.now() + 10_000;
      do {
        await tick();
        if (cond()) return;
      } while (Date.now() < end);
      throw new Error(what);
    };
    let reader: Promise<unknown> | undefined;
    let writer: Promise<unknown> | undefined;
    try {
      reader = store.getToken('ext');
      await waitFor(() => readHeld, 'the reload never reached its file read');
      writer = store.putToken('w', tok());
      // Quiet = nothing in flight at a turn of the event loop: whatever can run has run.
      await waitFor(() => renameHeld || inFlight === 0, 'the store never went quiet');
      readGate?.(); // the held read finishes now, after the write got as far as it could
      let finished = false;
      const both = Promise.allSettled([reader, writer]).then(() => {
        finished = true;
      });
      await waitFor(() => {
        releaseAll(); // the write's rename, whenever it gets there
        return finished;
      }, 'the read and the write never finished');
      await both;
      await reader;
      await writer;
    } finally {
      releaseAll();
      for (const spy of spies) spy.mockRestore();
      await Promise.allSettled([reader, writer]);
    }
    expect(await store.getToken('w')).toBeDefined();
    expect(await store.getToken('ext')).toBeDefined();
    expect(await (await FileTokenStore.open(file)).getToken('w')).toBeDefined();
  });

  describe('a step that changes nothing writes nothing', () => {
    /** Counts renames onto the state file (every write of the store ends in one). */
    const countStateWrites = (): { count: () => number; restore: () => void } => {
      const realRename = fs.rename.bind(fs);
      let n = 0;
      const spy = vi.spyOn(fs, 'rename').mockImplementation((async (a: string, b: string) => {
        if (b === file) n++;
        return realRename(a, b);
      }) as never);
      return { count: () => n, restore: () => spy.mockRestore() };
    };
    const noGrant = { bound: () => false, mint: () => [] };

    it('leaves the file alone for every no-op', async () => {
      const store = await FileTokenStore.open(file);
      await store.putCode('exp', codeRec({ expiresAt: 1_000 }));
      await store.putCode('used', codeRec({ usedAt: 500 }));
      await store.putToken('r', tok({ kind: 'refresh', expiresAt: 9_000 }));
      const writes = countStateWrites();
      try {
        const ops: Array<() => Promise<unknown>> = [
          () => store.exchangeCode('missing', 100, 'f', noGrant),
          () => store.exchangeCode('exp', 1_000, 'f', noGrant),
          () => store.exchangeCode('used', 100, 'f', noGrant),
          () => store.rotateRefresh('missing', 'c', 100, 60, () => []),
          () => store.issueCode('missing', 'x', codeRec()),
          () => store.touchToken('missing', 5),
          () => store.deletePending('missing'),
          () => store.revokeFamily('nobody', 100),
          () => store.sweepExpired(0),
          () => store.getToken('r'),
        ];
        for (const op of ops) await op();
        expect(writes.count()).toBe(0);
        await store.putToken('r2', tok());
        expect(writes.count()).toBe(1); // a real change still writes
      } finally {
        writes.restore();
      }
    });

    it('answers a step that changes nothing even when the disk refuses writes', async () => {
      const store = await FileTokenStore.open(file);
      const spy = vi.spyOn(fs, 'writeFile').mockRejectedValue(new Error('read-only disk'));
      try {
        expect(await store.rotateRefresh('missing', 'c', 100, 60, () => [])).toEqual({
          status: 'unknown',
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('a failed write leaves the document, no temp file, and the queue usable', async () => {
    const store = await FileTokenStore.open(file);
    await store.putToken('good', tok());
    const spy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('disk says no'));
    try {
      const failing = store.putToken('bad', tok());
      const behind = store.getToken('bad'); // queued behind the failing write
      await expect(failing).rejects.toThrow('disk says no');
      expect(await behind).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(await store.getToken('good')).toBeDefined();
    expect(await fs.readdir(path.dirname(file))).toEqual(['state.json']);
    await store.putToken('after', tok());
    expect(await store.getToken('after')).toBeDefined();
  });

  it('sees a write by a second instance that kept the size and the modification time', async () => {
    const a = await FileTokenStore.open(file);
    await a.putToken('h', tok({ familyId: 'AAAA' }));
    const when = new Date(Math.floor(Date.now() / 1000) * 1000 - 5_000);
    await fs.utimes(file, when, when);
    expect((await a.getToken('h'))?.familyId).toBe('AAAA'); // a now holds this file's stamp
    const b = await FileTokenStore.open(file);
    await b.putToken('h', tok({ familyId: 'BBBB' })); // same size, new file
    await fs.utimes(file, when, when);
    expect((await a.getToken('h'))?.familyId).toBe('BBBB');
  });

  describe('exchangeCode', () => {
    const grant = (bound: boolean, family = 'fam-x') => ({
      bound: () => bound,
      mint: () => [
        { hash: 'acc', record: tok({ familyId: family, expiresAt: 9_000 }) },
        { hash: 'ref', record: tok({ familyId: family, kind: 'refresh', expiresAt: 9_000 }) },
      ],
    });

    it('unknown and expired codes are invalid and change nothing', async () => {
      const store = await FileTokenStore.open(file);
      expect(await store.exchangeCode('nope', 1_000, 'f', grant(true))).toEqual({
        status: 'invalid',
      });
      await store.putCode('h', codeRec({ expiresAt: 1_000 }));
      expect(await store.exchangeCode('h', 1_000, 'f', grant(true))).toEqual({ status: 'invalid' });
      expect(await store.getToken('acc')).toBeUndefined();
    });

    it('a fresh code that is not bound is spent and stores nothing', async () => {
      const store = await FileTokenStore.open(file);
      await store.putCode('h', codeRec());
      expect(await store.exchangeCode('h', 1_000, 'f', grant(false))).toEqual({
        status: 'invalid',
      });
      expect(await store.getToken('acc')).toBeUndefined();
      // spent: a bound request now sees a used code, not a fresh one
      expect((await store.exchangeCode('h', 1_001, 'f', grant(true))).status).toBe('reused');
      expect(await store.getToken('acc')).toBeUndefined();
    });

    it('a fresh bound code stores the minted tokens and answers ok with a copy', async () => {
      const store = await FileTokenStore.open(file);
      await store.putCode('h', codeRec());
      const res = await store.exchangeCode('h', 1_000, 'fam-x', grant(true));
      expect(res).toMatchObject({ status: 'ok', record: { pendingId: 'p', usedAt: 1_000 } });
      expect((await store.getToken('acc'))?.familyId).toBe('fam-x');
      expect((await store.getToken('ref'))?.kind).toBe('refresh');
    });

    it('a used code with a request that is not bound changes nothing', async () => {
      const store = await FileTokenStore.open(file);
      await store.putCode('h', codeRec());
      await store.exchangeCode('h', 1_000, 'fam-x', grant(true));
      expect(await store.exchangeCode('h', 1_001, 'fam-x', grant(false))).toEqual({
        status: 'invalid',
      });
      expect((await store.getToken('acc'))?.revokedAt).toBeUndefined();
    });

    it('a used code with a bound request revokes the family, then counts 0', async () => {
      const store = await FileTokenStore.open(file);
      await store.putCode('h', codeRec());
      await store.exchangeCode('h', 1_000, 'fam-x', grant(true));
      await store.putToken('other', tok({ familyId: 'fam-y' }));
      expect(await store.exchangeCode('h', 1_001, 'fam-x', grant(true))).toEqual({
        status: 'reused',
        revoked: 2,
      });
      expect((await store.getToken('acc'))?.revokedAt).toBe(1_001);
      expect((await store.getToken('other'))?.revokedAt).toBeUndefined();
      expect(await store.exchangeCode('h', 1_002, 'fam-x', grant(true))).toEqual({
        status: 'reused',
        revoked: 0,
      });
    });

    it('a used code survives sweepExpired before its expiry and is dropped after', async () => {
      const store = await FileTokenStore.open(file);
      await store.putCode('h', codeRec({ expiresAt: 5_000 }));
      await store.exchangeCode('h', 1_000, 'fam-x', grant(true));
      await store.sweepExpired(4_999);
      expect((await store.exchangeCode('h', 4_999, 'fam-x', grant(true))).status).toBe('reused');
      await store.sweepExpired(5_000);
      expect((await store.exchangeCode('h', 5_000, 'fam-x', grant(true))).status).toBe('invalid');
    });

    it('a store file written by 0.9.0 (used code, no new fields) loads and behaves', async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(
        file,
        JSON.stringify({
          version: 1,
          clients: {},
          pending: {},
          codes: { old: codeRec({ usedAt: 900 }), fresh: codeRec() },
          tokens: {},
        }),
      );
      const store = await FileTokenStore.open(file);
      expect((await store.exchangeCode('old', 1_000, 'f', grant(true))).status).toBe('reused');
      expect((await store.exchangeCode('fresh', 1_000, 'f', grant(true))).status).toBe('ok');
    });
  });

  describe('rotateRefresh', () => {
    const mint = (rec: TokenRecord) => [
      { hash: 'acc2', record: { ...rec, kind: 'access' as const, expiresAt: 9_000 } },
      { hash: 'ref2', record: { ...rec, kind: 'refresh' as const, expiresAt: 9_000 } },
    ];
    const refresh = (over: Partial<TokenRecord> = {}) =>
      tok({ kind: 'refresh', familyId: 'fam', expiresAt: 9_000, ...over });
    const CLIENT = 'https://claude.ai/c';

    it('an unknown token is unknown and changes nothing', async () => {
      const store = await FileTokenStore.open(file);
      expect(await store.rotateRefresh('nope', CLIENT, 1_000, 60, mint)).toEqual({
        status: 'unknown',
      });
    });

    it.each([
      ['an access token', { kind: 'access' as const }],
      ['a revoked token', { revokedAt: 5 }],
      ['an expired token', { expiresAt: 1_000 }],
      ['another client', { clientId: 'https://claude.ai/other' }],
    ])('%s is rejected and its family revoked', async (_name, over) => {
      const store = await FileTokenStore.open(file);
      await store.putToken('r', refresh(over));
      await store.putToken('sibling', tok({ familyId: 'fam', expiresAt: 9_000 }));
      const res = await store.rotateRefresh('r', CLIENT, 1_000, 60, mint);
      expect(res.status).toBe('rejected');
      expect((await store.getToken('sibling'))?.revokedAt).toBe(1_000);
      expect(await store.getToken('acc2')).toBeUndefined();
    });

    it('a rotated token used outside the grace window is reuse and revokes the family', async () => {
      const store = await FileTokenStore.open(file);
      await store.putToken('r', refresh({ rotatedAt: 1_000 }));
      await store.putToken('new', tok({ familyId: 'fam', expiresAt: 9_000 }));
      const res = await store.rotateRefresh('r', CLIENT, 1_061, 60, mint);
      expect(res).toMatchObject({ status: 'reused', familyId: 'fam' });
      expect((await store.getToken('new'))?.revokedAt).toBe(1_061);
      expect(await store.getToken('acc2')).toBeUndefined();
    });

    it('rotates, and a second use inside the window gets a pair with rotatedAt unmoved', async () => {
      const store = await FileTokenStore.open(file);
      await store.putToken('r', refresh());
      const first = await store.rotateRefresh('r', CLIENT, 1_000, 60, mint);
      expect(first).toMatchObject({ status: 'ok', record: { familyId: 'fam' } });
      expect((await store.getToken('acc2'))?.kind).toBe('access');
      const second = await store.rotateRefresh('r', CLIENT, 1_060, 60, mint);
      expect(second.status).toBe('ok');
      expect((await store.getToken('r'))?.rotatedAt).toBe(1_000);
    });

    it('a revoked family writes nothing', async () => {
      const store = await FileTokenStore.open(file);
      await store.putToken('r', refresh());
      await store.revokeFamily('fam', 500);
      const res = await store.rotateRefresh('r', CLIENT, 1_000, 60, mint);
      expect(res.status).toBe('rejected');
      expect(await store.getToken('acc2')).toBeUndefined();
      expect(await store.getToken('ref2')).toBeUndefined();
    });
  });

  it('issueCode stores the code once and deletes the pending row', async () => {
    const store = await FileTokenStore.open(file);
    await store.putPending({
      id: 'pid',
      clientId: 'https://claude.ai/c',
      clientName: 'Claude',
      redirectUri: 'http://localhost/callback',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      resource: 'https://b.example.com/mcp',
      scope: 'vault',
      state: 's',
      nonce: 'n',
      expiresAt: 9_000,
      loopbackOnly: false,
    });
    expect(await store.issueCode('pid', 'c1', codeRec({ pendingId: 'pid' }))).toBe(true);
    expect(await store.getPending('pid')).toBeUndefined();
    expect(await store.issueCode('pid', 'c2', codeRec({ pendingId: 'pid' }))).toBe(false);
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { codes: Record<string, unknown> };
    expect(Object.keys(raw.codes)).toEqual(['c1']);
  });

  it('touchToken sets lastUsedAt only, keeps a revocation, and never creates a row', async () => {
    const store = await FileTokenStore.open(file);
    await store.putToken('a', tok({ revokedAt: 7 }));
    await store.touchToken('a', 99);
    expect(await store.getToken('a')).toMatchObject({ revokedAt: 7, lastUsedAt: 99 });
    await store.touchToken('missing', 99);
    expect(await store.getToken('missing')).toBeUndefined();
  });

  it('revokeFamily and revokeAll stamp revokedAt; sweepExpired drops dead rows', async () => {
    const store = await FileTokenStore.open(file);
    await store.putToken('a', tok({ familyId: 'f1' }));
    await store.putToken('b', tok({ familyId: 'f1', kind: 'refresh', expiresAt: 9_000 }));
    await store.putToken('c', tok({ familyId: 'f2' }));
    expect(await store.revokeFamily('f1', 100)).toBe(2);
    expect((await store.getToken('a'))?.revokedAt).toBe(100);
    expect((await store.getToken('c'))?.revokedAt).toBeUndefined();
    await store.sweepExpired(2_500); // a (expired 2000) and c (expired 2000) gone, b stays (9000)
    expect(await store.getToken('a')).toBeUndefined();
    expect(await store.getToken('b')).toBeDefined();
    expect(await store.revokeAll(200)).toBe(1);
  });

  it('serialises concurrent mutations without losing writes', async () => {
    const store = await FileTokenStore.open(file);
    await Promise.all(Array.from({ length: 50 }, (_, i) => store.putToken(`h${i}`, tok())));
    const reopened = await FileTokenStore.open(file);
    let n = 0;
    for (let i = 0; i < 50; i++) if (await reopened.getToken(`h${i}`)) n++;
    expect(n).toBe(50);
  });

  it('reloads when another process changed the file', async () => {
    const a = await FileTokenStore.open(file);
    const b = await FileTokenStore.open(file);
    await a.putToken('x', tok());
    await new Promise((r) => setTimeout(r, 20));
    expect(await b.getToken('x')).toBeDefined();
  });

  it('drops its in-memory document when the file is reset or removed underneath it', async () => {
    const a = await FileTokenStore.open(file);
    const b = await FileTokenStore.open(file);
    await a.putToken('x', tok());
    await new Promise((r) => setTimeout(r, 20));
    expect(await b.getToken('x')).toBeDefined();

    // `revoke-all --reset` writes the empty document through the same
    // tmp+rename path, so every live store reloads it on the next access.
    await writeEmptyStateFile(file);
    expect(await a.getToken('x')).toBeUndefined();
    expect(await b.getToken('x')).toBeUndefined();

    // A plain unlink (anyone's `rm`, an older CLI) must not be resurrectable
    // either: the next write starts from an empty document, not from the
    // tokens the removal was meant to destroy.
    await a.putToken('y', tok());
    await fs.unlink(file);
    expect(await a.getToken('y')).toBeUndefined();
    await a.putToken('z', tok());
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { tokens: Record<string, unknown> };
    expect(Object.keys(raw.tokens)).toEqual(['z']);
  });

  it('caps live pending rows, evicting the oldest-expiring first', async () => {
    const store = await FileTokenStore.open(file);
    for (let i = 0; i < 20; i++) {
      await store.putPending({
        id: `p${i}`,
        clientId: 'https://claude.ai/c',
        clientName: 'Claude',
        redirectUri: 'http://localhost/callback',
        codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        resource: 'https://b.example.com/mcp',
        scope: 'vault',
        state: 's',
        nonce: 'n',
        // All pending rows share one TTL, so a later creation always expires later.
        expiresAt: 1_000 + i,
        loopbackOnly: false,
      });
    }
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as {
      pending: Record<string, unknown>;
    };
    expect(Object.keys(raw.pending)).toHaveLength(16);
    expect(await store.getPending('p3')).toBeUndefined(); // oldest four evicted
    expect(await store.getPending('p4')).toBeDefined();
    expect(await store.getPending('p19')).toBeDefined();
  });

  it('rolls back in-memory state when a write fails, and stays usable afterward', async () => {
    const store = await FileTokenStore.open(file);
    await store.putToken('good', tok());
    const stateDir = path.dirname(file);
    await fs.rm(stateDir, { recursive: true, force: true }); // next write will fail (ENOENT)
    await expect(store.putToken('bad', tok())).rejects.toThrow();
    expect(await store.getToken('bad')).toBeUndefined(); // rolled back, not just unpersisted
    await fs.mkdir(stateDir, { recursive: true }); // conditions recover
    await store.putToken('again', tok()); // the queue isn't wedged by the earlier failure
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as { tokens: Record<string, unknown> };
    // 'good' is gone with the file it lived in: a vanished state file resets the
    // in-memory document (see the reset/remove test above), so only the write
    // made after the directory came back survives.
    expect(Object.keys(raw.tokens).sort()).toEqual(['again']);
  });

  it('refuses a corrupt or newer file with StoreCorruptError naming the path', async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{not json');
    await expect(FileTokenStore.open(file)).rejects.toBeInstanceOf(StoreCorruptError);
    await fs.writeFile(
      file,
      JSON.stringify({ version: 2, clients: {}, pending: {}, codes: {}, tokens: {} }),
    );
    await expect(FileTokenStore.open(file)).rejects.toThrow(file);
  });
});
