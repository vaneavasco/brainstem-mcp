import { createHash, timingSafeEqual } from 'node:crypto';
import { type NextFunction, type Request, type Response, Router, urlencoded } from 'express';
import type { Config } from '../../config.ts';
import type { Logger } from '../../logger.ts';
import { randomToken, sha256hex } from '../hash.ts';
import type { AuthDeps } from '../mount.ts';
import type { CodeRecord, TokenRecord, TokenWrite } from '../store/types.ts';

export const ROTATION_GRACE_MS = 60_000;

const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/** RFC 7636 §4.6: `code_challenge === base64url(sha256(code_verifier))`. */
export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!CODE_VERIFIER_RE.test(codeVerifier)) return false;
  const digest = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return (
    digest.length === codeChallenge.length &&
    timingSafeEqual(Buffer.from(digest), Buffer.from(codeChallenge))
  );
}

function strParam(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function noStore(res: Response): void {
  res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
}

function invalidRequest(res: Response, description: string): void {
  res.status(400).json({ error: 'invalid_request', error_description: description });
}

function invalidGrant(res: Response): void {
  res.status(400).json({ error: 'invalid_grant' });
}

/**
 * RFC 6749 §3.2 / RFC 7009 §2.1: both the token and revocation endpoints only accept
 * `application/x-www-form-urlencoded` bodies. Shared by `/oauth/token` and
 * `/oauth/revoke` so a JSON (or missing) content type gets the same 415 either way.
 */
function requireFormEncoded(req: Request, res: Response, next: NextFunction): void {
  noStore(res);
  if (!req.is('application/x-www-form-urlencoded')) {
    res.status(415).json({
      error: 'invalid_request',
      error_description: 'use application/x-www-form-urlencoded',
    });
    return;
  }
  next();
}

interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

type IssueBase = Pick<TokenRecord, 'familyId' | 'clientId' | 'clientName' | 'resource' | 'scope'>;

/** Both presentations of one code name the same family without the code row storing it. */
export function familyIdForCode(codeHash: string): string {
  return sha256hex(`family:${codeHash}`).slice(0, 32);
}

/**
 * Makes a fresh access/refresh pair sharing `base`'s family and binding fields. Pure: it stores
 * nothing; the store writes the two rows inside the step that decided to issue them.
 */
function mintPair(
  now: number,
  cfg: Config,
  base: IssueBase,
): { response: TokenResponse; writes: TokenWrite[] } {
  const access = randomToken();
  const refresh = randomToken();
  return {
    response: {
      access_token: access,
      token_type: 'Bearer',
      expires_in: cfg.accessTokenTtlS,
      refresh_token: refresh,
      scope: base.scope,
    },
    writes: [
      {
        hash: sha256hex(access),
        record: { ...base, kind: 'access', expiresAt: now + cfg.accessTokenTtlS * 1000 },
      },
      {
        hash: sha256hex(refresh),
        record: { ...base, kind: 'refresh', expiresAt: now + cfg.refreshTokenTtlS * 1000 },
      },
    ],
  };
}

async function handleAuthorizationCode(
  req: Request,
  res: Response,
  config: Config,
  logger: Logger,
  auth: AuthDeps,
): Promise<void> {
  const body = req.body as Record<string, unknown>;
  const code = strParam(body.code);
  const clientId = strParam(body.client_id);
  const redirectUri = strParam(body.redirect_uri);
  const codeVerifier = strParam(body.code_verifier);
  const resource = strParam(body.resource);
  if (!code || !clientId || !redirectUri || !codeVerifier) {
    invalidRequest(res, 'code, client_id, redirect_uri and code_verifier are required');
    return;
  }

  const now = auth.now();
  const codeHash = sha256hex(code);
  const familyId = familyIdForCode(codeHash);
  let minted: ReturnType<typeof mintPair> | undefined;
  const result = await auth.store.exchangeCode(codeHash, now, familyId, {
    // Every comparison runs (no short-circuit), so the response time does not tell which
    // of the four failed.
    bound(rec: CodeRecord): boolean {
      const checks = [
        rec.clientId === clientId,
        rec.redirectUri === redirectUri,
        verifyPkceS256(codeVerifier, rec.codeChallenge),
        !resource || resource === rec.resource,
      ];
      return checks.filter(Boolean).length === checks.length;
    },
    mint(rec: CodeRecord): TokenWrite[] {
      minted = mintPair(now, config, {
        familyId,
        clientId: rec.clientId,
        clientName: rec.clientName,
        resource: rec.resource,
        scope: rec.scope,
      });
      return minted.writes;
    },
  });

  if (result.status === 'reused') {
    // Only a complete, valid second request ends the session: someone who merely saw the code
    // cannot close the owner's tokens (the store ran this only for a bound request).
    logger.warn(
      { familyId, revoked: result.revoked },
      result.revoked > 0
        ? 'oauth authorization code reused; family revoked'
        : 'oauth authorization code reused',
    );
    invalidGrant(res);
    return;
  }
  if (result.status === 'invalid' || !minted) {
    invalidGrant(res);
    return;
  }
  logger.info({ clientName: result.record.clientName, familyId }, 'oauth token issued');
  res.status(200).json(minted.response);
}

async function handleRefreshToken(
  req: Request,
  res: Response,
  config: Config,
  logger: Logger,
  auth: AuthDeps,
): Promise<void> {
  const body = req.body as Record<string, unknown>;
  const refreshToken = strParam(body.refresh_token);
  const clientId = strParam(body.client_id);
  if (!refreshToken || !clientId) {
    invalidRequest(res, 'refresh_token and client_id are required');
    return;
  }

  const now = auth.now();
  let minted: ReturnType<typeof mintPair> | undefined;
  const result = await auth.store.rotateRefresh(
    sha256hex(refreshToken),
    clientId,
    now,
    ROTATION_GRACE_MS,
    (rec) => {
      minted = mintPair(now, config, {
        familyId: rec.familyId,
        clientId: rec.clientId,
        clientName: rec.clientName,
        resource: rec.resource,
        scope: rec.scope,
      });
      return minted.writes;
    },
  );
  if (result.status === 'unknown') {
    invalidGrant(res);
    return;
  }
  if (result.status !== 'ok') {
    logger.warn(
      { familyId: result.familyId },
      result.status === 'rejected'
        ? 'oauth refresh token rejected; family revoked'
        : 'oauth refresh token reuse detected; family revoked',
    );
    invalidGrant(res);
    return;
  }
  if (!minted) {
    invalidGrant(res);
    return;
  }
  logger.info(
    { clientName: result.record.clientName, familyId: result.record.familyId },
    'oauth token rotated',
  );
  res.status(200).json(minted.response);
}

export function createTokenRouter(config: Config, logger: Logger, auth: AuthDeps): Router {
  const router = Router();

  router.post(
    '/oauth/token',
    requireFormEncoded,
    urlencoded({ extended: false, limit: '8kb' }),
    async (req: Request, res: Response) => {
      const grantType = strParam((req.body as Record<string, unknown>).grant_type);
      if (grantType === 'authorization_code') {
        await handleAuthorizationCode(req, res, config, logger, auth);
        return;
      }
      if (grantType === 'refresh_token') {
        await handleRefreshToken(req, res, config, logger, auth);
        return;
      }
      res.status(400).json({ error: 'unsupported_grant_type' });
    },
  );

  router.post(
    '/oauth/revoke',
    requireFormEncoded,
    urlencoded({ extended: false, limit: '8kb' }),
    async (req: Request, res: Response) => {
      const token = strParam((req.body as Record<string, unknown>).token);
      if (token) {
        const rec = await auth.store.getToken(sha256hex(token));
        if (rec) await auth.store.revokeFamily(rec.familyId, auth.now());
      }
      res.status(200).end();
    },
  );

  return router;
}
