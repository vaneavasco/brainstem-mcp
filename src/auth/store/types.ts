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
  /** Family of the tokens issued from this code; written when the code is consumed. */
  familyId?: string;
  /** Set when the code was presented again, validly, after it was used. */
  reusedAt?: number;
}

export type CodeConsumeResult =
  | { status: 'ok'; record: CodeRecord }
  | { status: 'reused'; record: CodeRecord }
  | { status: 'invalid' };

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

export interface TokenStore {
  getClient(clientId: string): Promise<ClientRecord | undefined>;
  putClient(rec: ClientRecord): Promise<void>;
  putPending(rec: PendingRecord): Promise<void>;
  getPending(id: string): Promise<PendingRecord | undefined>;
  deletePending(id: string): Promise<void>;
  putCode(hash: string, rec: CodeRecord): Promise<void>;
  /** Unknown or expired: `invalid`. Already used: `reused` (nothing changes). Otherwise marks
   *  `usedAt` and `familyId` and answers `ok`. */
  consumeCode(hash: string, now: number, familyId: string): Promise<CodeConsumeResult>;
  /** One write: sets `reusedAt` on the code (kept if already set) and revokes every token of
   *  its family. Returns how many tokens it newly revoked; 0 for an unknown code or one
   *  without a family. */
  flagCodeReuse(hash: string, now: number): Promise<number>;
  /** `gone` when the store no longer holds the code (it expired and was swept): the caller
   *  cannot then prove the code was not presented again, and treats it like `flagged`. */
  codeReuseState(hash: string): Promise<'clear' | 'flagged' | 'gone'>;
  putToken(hash: string, rec: TokenRecord): Promise<void>;
  getToken(hash: string): Promise<TokenRecord | undefined>;
  updateToken(hash: string, patch: Partial<TokenRecord>): Promise<void>;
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
