import type { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { TestMachineHomeEnv } from './state-home.ts';
import { STDIO_ENTRY } from './stdio-entry.ts';

const STDERR_TAIL_CHARS = 4_000;

export interface StdioClientOptions {
  /** Arguments after the entry file (`--vault <path>`, ...). */
  args: string[];
  /** Merged over `process.env`. */
  env?: Record<string, string | undefined> | TestMachineHomeEnv;
  /** The program to run; defaults to the stdio entry (source or bundle, see `stdio-entry.ts`). */
  entry?: string;
  /** The MCP client's own name. */
  clientName?: string;
}

export interface StdioClientSession {
  client: Client;
  transport: StdioClientTransport;
  /** Everything the child has written to stderr so far. */
  stderr(): string;
  /**
   * Wraps a later call: when it rejects, the error that surfaces carries the original as `cause`
   * and the child's last stderr. A call that succeeds is returned as it is.
   */
  guard<T>(call: Promise<T>): Promise<T>;
}

const STDERR_END_WAIT_MS = 2_000;

/** Resolves when the child's stderr stream has ended, or after STDERR_END_WAIT_MS. */
function stderrEnded(transport: StdioClientTransport): Promise<void> {
  const stream = transport.stderr as Readable | null;
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      stream.off('end', done);
      stream.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, STDERR_END_WAIT_MS);
    stream.once('end', done);
    stream.once('close', done);
  });
}

/** The original error, plus the last words of the child, as one error with `cause`. */
function explained(error: unknown, stderr: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const tail = stderr.length > STDERR_TAIL_CHARS ? stderr.slice(-STDERR_TAIL_CHARS) : stderr;
  return new Error(`${message}\n--- child stderr (last ${STDERR_TAIL_CHARS} chars) ---\n${tail}`, {
    cause: error,
  });
}

/**
 * Starts the stdio server as a child process and connects a client. Stderr is collected from the
 * child's first byte (an unread pipe loses the child's last words, and can block a child that
 * writes more than the pipe holds). Whatever fails, `connect` included, comes back with the
 * child's stderr attached. The SDK does not expose the child's exit code or signal, so those are
 * not in the message.
 */
export async function startStdioClient(opts: StdioClientOptions): Promise<StdioClientSession> {
  const client = new Client(
    { name: opts.clientName ?? 'stdio-test', version: '0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [opts.entry ?? STDIO_ENTRY, ...opts.args],
    env: {
      ...(process.env as Record<string, string>),
      ...(opts.env as Record<string, string> | undefined),
    },
    stderr: 'pipe',
  });
  let collected = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    collected += chunk.toString();
  });
  const stderr = () => collected;
  const guard = async <T>(call: Promise<T>): Promise<T> => {
    try {
      return await call;
    } catch (error) {
      // the child's last bytes can still be in flight when the connection closes: wait for its
      // stderr stream to end, but never longer than STDERR_END_WAIT_MS (a child that is still
      // alive keeps it open)
      await stderrEnded(transport);
      throw explained(error, collected);
    }
  };
  try {
    await guard(client.connect(transport));
  } catch (error) {
    // a child that is alive but hung must not outlive the failed start
    await transport.close().catch(() => {});
    throw error;
  }
  return { client, transport, stderr, guard };
}
