/**
 * Where the CLI reaches the app it started. `compose.yaml` publishes the port on
 * `BIND_ADDRESS` (default 127.0.0.1), so every check the CLI makes of its own
 * app uses that same address, not a hard-coded loopback.
 */
const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';

export function localPortOf(env: Map<string, string>): number {
  const port = Number(env.get('PORT'));
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT;
}

/** The address as written, trimmed and without IPv6 brackets; `''` when unset. */
function bareBindAddress(env: Map<string, string>): string {
  const raw = (env.get('BIND_ADDRESS') ?? '').trim();
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
}

/** The host to put in a URL to reach the published port. */
export function localHostOf(env: Map<string, string>): string {
  const bare = bareBindAddress(env);
  if (bare === '' || bare === '0.0.0.0') return DEFAULT_HOST;
  if (bare === '::') return '[::1]';
  return bare.includes(':') ? `[${bare}]` : bare;
}

export function localBaseUrlOf(env: Map<string, string>): string {
  return `http://${localHostOf(env)}:${localPortOf(env)}`;
}

/** The address to try binding on to learn whether the published port is free. */
export function publishHostOf(env: Map<string, string>): string {
  const bare = bareBindAddress(env);
  return bare === '' ? DEFAULT_HOST : bare;
}
