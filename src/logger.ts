import pino, { type Logger } from 'pino';
import type { LogLevel } from './config.ts';

export type { Logger };

const SECRET_KEYS = [
  'token',
  'access_token',
  'refresh_token',
  'client_secret',
  'code',
  'code_verifier',
  'authorization',
  'refresh_token_enc',
];

function redactPaths(): string[] {
  const paths: string[] = [];
  for (const key of SECRET_KEYS) {
    paths.push(key, `*.${key}`, `*.*.${key}`, `req.headers.${key}`, `res.headers.${key}`);
  }
  paths.push('req.headers.cookie', 'res.headers["set-cookie"]');
  return paths;
}

/** What an error's `code` must look like to be logged: an identifier (`ENOSPC`, `ERR_INVALID_URL`,
 *  `UND_ERR_SOCKET`, `WATCH_RESUMED`). An authorization code or a token is base64url text of 43
 *  characters or more, so it can never match, even if some code put a secret into an error. */
const ERROR_CODE_SHAPE = /^[A-Z][A-Z0-9_]{1,39}$/;

/** The standard `err` serializer (type, message, stack, and the error's own properties), plus
 *  `errorCode` when the error's code is identifier-shaped. The error's own `code` stays under
 *  the redaction rules: `code` is the OAuth authorization code in requests, so the redaction list
 *  cannot drop it. */
function serializeError(error: unknown): pino.SerializedError {
  const serialized = pino.stdSerializers.err(error as Error);
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && ERROR_CODE_SHAPE.test(code)
    ? Object.assign(serialized, { errorCode: code })
    : serialized;
}

export function createLogger(level: LogLevel, destination?: NodeJS.WritableStream): Logger {
  const options: pino.LoggerOptions = {
    level,
    base: undefined,
    serializers: { err: serializeError },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: redactPaths(), censor: '[REDACTED]' },
  };
  return destination ? pino(options, destination) : pino(options);
}
