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

// Note: `*.*.code` does not reach into array elements, so a `code` inside the inner errors of an
// AggregateError (`err.errors[0].code`) is not covered by the paths below; that was so before
// `errorCode` existed.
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
  // A serializer must never throw because of what it was given: `code` can be a getter that
  // throws, and a log call inside a `catch` that throws skips whatever follows it.
  let code: unknown;
  try {
    code = (error as { code?: unknown } | null | undefined)?.code;
  } catch {
    return serialized;
  }
  // `serialized === error` when pino did not take the value for an error: never write into the
  // caller's own object
  return serialized !== (error as unknown) &&
    typeof code === 'string' &&
    ERROR_CODE_SHAPE.test(code)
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
