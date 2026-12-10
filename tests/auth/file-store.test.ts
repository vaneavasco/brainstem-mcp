import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  it('consumeCode answers ok, reused or invalid', async () => {
    const store = await FileTokenStore.open(file);
    await store.putCode('h', codeRec({ expiresAt: 1_000 }));
    expect(await store.consumeCode('h', 1_500, 'f')).toEqual({ status: 'invalid' }); // expired
    expect(await store.consumeCode('nope', 1_000, 'f')).toEqual({ status: 'invalid' });
    await store.putCode('h2', codeRec({ expiresAt: 5_000 }));
    const first = await store.consumeCode('h2', 1_000, 'fam-a');
    expect(first).toMatchObject({ status: 'ok', record: { pendingId: 'p', familyId: 'fam-a' } });
    const second = await store.consumeCode('h2', 1_001, 'fam-b');
    expect(second).toMatchObject({
      status: 'reused',
      record: { familyId: 'fam-a', usedAt: 1_000 },
    });
    // a reused answer changes nothing
    expect(await store.consumeCode('h2', 1_002, 'fam-c')).toMatchObject({
      status: 'reused',
      record: { familyId: 'fam-a', usedAt: 1_000 },
    });
    // once expired it is invalid again
    expect(await store.consumeCode('h2', 5_000, 'fam-d')).toEqual({ status: 'invalid' });
  });

  it('a used code survives sweepExpired until it expires', async () => {
    const store = await FileTokenStore.open(file);
    await store.putCode('h', codeRec({ expiresAt: 5_000 }));
    await store.consumeCode('h', 1_000, 'fam');
    await store.sweepExpired(4_999);
    expect((await store.consumeCode('h', 4_999, 'x')).status).toBe('reused');
    await store.sweepExpired(5_000);
    expect(await store.consumeCode('h', 5_000, 'x')).toEqual({ status: 'invalid' });
  });

  it('flagCodeReuse revokes the family, counts it, and returns 0 the second time', async () => {
    const store = await FileTokenStore.open(file);
    await store.putCode('h', codeRec({ expiresAt: 5_000 }));
    await store.consumeCode('h', 1_000, 'fam-a');
    await store.putToken('a', tok({ familyId: 'fam-a', expiresAt: 9_000 }));
    await store.putToken('r', tok({ familyId: 'fam-a', kind: 'refresh', expiresAt: 9_000 }));
    await store.putToken('o', tok({ familyId: 'fam-other', expiresAt: 9_000 }));
    expect(await store.codeReuseState('h')).toBe('clear');
    expect(await store.flagCodeReuse('h', 2_000)).toBe(2);
    expect(await store.codeReuseState('h')).toBe('flagged');
    expect((await store.getToken('a'))?.revokedAt).toBe(2_000);
    expect((await store.getToken('o'))?.revokedAt).toBeUndefined();
    expect(await store.flagCodeReuse('h', 3_000)).toBe(0);
    expect((await store.consumeCode('h', 3_001, 'x')).status).toBe('reused');
    expect(await store.flagCodeReuse('unknown', 3_000)).toBe(0);
    expect(await store.codeReuseState('unknown')).toBe('gone');
    await store.sweepExpired(5_000);
    expect(await store.codeReuseState('h')).toBe('gone'); // expired and swept
  });

  it('a store file written without familyId / reusedAt loads', async () => {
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
    expect((await store.consumeCode('old', 1_000, 'f')).status).toBe('reused');
    expect(await store.flagCodeReuse('old', 1_000)).toBe(0); // no family recorded
    expect((await store.consumeCode('fresh', 1_000, 'f')).status).toBe('ok');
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
