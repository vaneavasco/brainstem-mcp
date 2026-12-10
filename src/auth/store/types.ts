export interface ClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  fetchedAt: number;
  expiresAt: number;
  negative?: true;
}

export interface PendingRecord {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  state: string;
  nonce: string;
  expiresAt: number;
  loopbackOnly: boolean;
}

/**
 * Self-contained: carries its own copy of the binding fields from the
 * `PendingRecord` it was minted from, so the code stays valid (and its
 * PKCE/redirect binding checkable) even after that pending row is deleted.
 * `pendingId` is kept only for tracing back to the original request.
 */
export interface CodeRecord {
  pendingId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  scope: string;
  expiresAt: number;
  usedAt?: number;
}

export interface TokenRecord {
  kind: 'access' | 'refresh';
  familyId: string;
  clientId: string;
  clientName: string;
  resource: string;
  scope: string;
  expiresAt: number;
  rotatedAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
}

/** One token row to store: its SHA-256 hash and its record. */
export interface TokenWrite {
  hash: string;
  record: TokenRecord;
}

/** What a token request says about a code; both parts run inside the store's one step. */
export interface CodeGrant {
  /** True when the request is complete and valid for this code. Synchronous. */
  bound(rec: CodeRecord): boolean;
  /** The tokens to store. Synchronous; called only for a fresh code whose `bound` was true. */
  mint(rec: CodeRecord): TokenWrite[];
}

export type CodeExchangeResult =
  | { status: 'ok'; record: CodeRecord }
  | { status: 'reused'; revoked: number }
  | { status: 'invalid' };

export type RefreshRotateResult =
  | { status: 'ok'; record: TokenRecord }
  | { status: 'rejected' | 'reused'; familyId: string; revoked: number }
  | { status: 'unknown' };

/**
 * Every OAuth decision that reads and then writes is ONE method here, run as one step of the
 * store's queue (see `FileTokenStore`); the interface offers no loose write of a token or a code.
 */
export interface TokenStore {
  getClient(clientId: string): Promise<ClientRecord | undefined>;
  putClient(rec: ClientRecord): Promise<void>;
  putPending(rec: PendingRecord): Promise<void>;
  getPending(id: string): Promise<PendingRecord | undefined>;
  deletePending(id: string): Promise<void>;
  /** When the pending request exists: deletes it, stores the code, answers `true`; otherwise
   *  `false` and nothing changes. Two approvals of one request cannot both succeed. */
  issueCode(pendingId: string, codeHash: string, rec: CodeRecord): Promise<boolean>;
  /**
   * Unknown or expired code: `invalid`. A used code: when the request is bound, revokes every
   * token of `familyId` (`reused`), otherwise `invalid`. A fresh code is marked used; when the
   * request is not bound that is all (`invalid`), when it is, the minted tokens are stored (`ok`).
   */
  exchangeCode(
    hash: string,
    now: number,
    familyId: string,
    grant: CodeGrant,
  ): Promise<CodeExchangeResult>;
  /**
   * The whole refresh decision in one step: unknown token, rejection (wrong kind, revoked,
   * expired, other client: the family is revoked), reuse outside `graceMs` (family revoked), or
   * rotation (`rotatedAt` set once, the minted tokens stored).
   */
  rotateRefresh(
    hash: string,
    clientId: string,
    now: number,
    graceMs: number,
    mint: (rec: TokenRecord) => TokenWrite[],
  ): Promise<RefreshRotateResult>;
  getToken(hash: string): Promise<TokenRecord | undefined>;
  /** Sets `lastUsedAt` on an existing row and nothing else. */
  touchToken(hash: string, lastUsedAt: number): Promise<void>;
  /** Returns the number of tokens newly revoked by this call. */
  revokeFamily(familyId: string, now: number): Promise<number>;
  /**
   * Returns the number of tokens that are in revoked state after the call
   * (already-revoked tokens are included; their `revokedAt` is never
   * overwritten). Also clears pending authorizations and codes.
   */
  revokeAll(now: number): Promise<number>;
  sweepExpired(now: number): Promise<void>; // drops expired pending/codes/tokens/negative clients
}

export class StoreCorruptError extends Error {
  readonly filePath: string;

  constructor(filePath: string, reason: string) {
    super(
      `Auth state file ${filePath} is unusable (${reason}). Fix it or run \`./brainstem revoke-all --reset\`.`,
    );
    this.name = 'StoreCorruptError';
    this.filePath = filePath;
  }
}
