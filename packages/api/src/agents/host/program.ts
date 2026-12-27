import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { Agent as HttpAgent, request as requestHttp } from 'node:http';
import { Agent as HttpsAgent, request as requestHttps } from 'node:https';
import {
  serializeMessage,
  parseJSONRPCMessage,
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
} from '@modelcontextprotocol/client';
import type { JSONRPCMessage, Transport } from '@modelcontextprotocol/client';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { ProgramStart, ProgramStarter, ProgramValues } from '~/mcp/types';
import type { RunHostSettings } from './settings';
import type { RunHostTarget } from './client';
import { createLineReader } from './lines';

export const PROGRAM_PATHS = {
  /** Starts a program. The answer goes on for as long as it runs, one message to a line. */
  open: '/api/agents/programs',
  /** Takes what is written to a program, and ends it (`DELETE`). */
  messages: '/api/agents/programs/messages',
} as const;

/** Names a program and the replica that runs it. */
export const PROGRAM_HEADER = 'x-librechat-program';
/** Counts what is written to a program, so that nothing which is sent again is written twice. */
export const PROGRAM_STEP_HEADER = 'x-librechat-program-step';

/** Below the 1 MB that common proxies take in one request. */
const CHUNK_BYTES = 512 * 1024;
/** A program that does not end by itself is stopped after about 4 seconds. */
const CLOSE_TIMEOUT_MS = 5000;

/** Starts a program: which server's and for whom. Its command is read where it runs. */
export interface ProgramRequest {
  server: string;
  person?: { userId: string; tenantId?: string };
  values: ProgramValues;
  maxBufferSize?: number;
}

export const programSchema: z.ZodType<ProgramRequest> = z
  .object({
    server: z.string().min(1),
    person: z.object({ userId: z.string().min(1), tenantId: z.string().optional() }).optional(),
    values: z.object({
      saved: z.record(z.string(), z.string()).optional(),
      body: z
        .object({
          agentId: z.string().optional(),
          messageId: z.string().optional(),
          conversationId: z.string().optional(),
          parentMessageId: z.string().optional(),
        })
        .optional(),
      signIn: z.record(z.string(), z.string().nullable()),
    }),
    maxBufferSize: z.number().int().positive().optional(),
  })
  .strict();

const REASONS = {
  unknown_program: 'the agent host has no program of this name in its settings',
  program_settings_differ:
    'the agent host and the web process have different settings for it, or different environment variables that they use',
  program_person_unavailable: 'the agent host did not find the account it runs for',
  program_not_started: 'it could not be started, see the log of the agent host',
  program_unavailable: 'the agent host could not be reached',
  program_gone: 'the connection to it was lost',
} as const;

export type ProgramFailure = keyof typeof REASONS;

const refusalSchema = z.object({ error: z.object({ code: z.string() }) });
const isFailure = (code: string): code is ProgramFailure => code in REASONS;

/** Says why a program does not run, and nothing that its settings or its output hold. */
export class ProgramError extends Error {
  constructor(
    readonly code: ProgramFailure,
    serverName: string,
  ) {
    super(`The program of the MCP server "${serverName}" is not running: ${REASONS[code]}`);
    this.name = 'ProgramError';
  }
}

async function readRefusal(answer: IncomingMessage): Promise<ProgramFailure> {
  let text = '';
  try {
    for await (const chunk of answer) text += chunk;
    const { code } = refusalSchema.parse(JSON.parse(text)).error;
    if (isFailure(code)) return code;
  } catch {
    /** A proxy answers in its own words. */
  }
  return 'program_unavailable';
}

/** Kept open between messages. One that turns out closed is sent again, see `PROGRAM_STEP_HEADER`. */
const agents = {
  'http:': new HttpAgent({ keepAlive: true }),
  'https:': new HttpsAgent({ keepAlive: true }),
};

type ProgramHost = Pick<RunHostSettings, 'host' | 'programPingMs' | 'programIdleMs'>;

/**
 * The web process's end of a program that runs in the agent host. Closing it, or losing the
 * connection, ends the program.
 */
class RemoteProgram implements Transport {
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  onmessage?: Transport['onmessage'];
  /**
   * The SDK knows a program by these two. It then takes silence at its first question for an older
   * program, and not for a failed request.
   */
  readonly stderr = null;
  readonly pid = null;

  private stream?: ClientRequest;
  private program?: string;
  private settle?: (error?: Error) => void;
  private timer?: NodeJS.Timeout;
  private ended = false;
  private step = 0;
  /** When the host was last heard, and when it last heard from here. */
  private heardAt = 0;
  private spokeAt = 0;
  /** The last message in line. They go out one at a time, in the order they were given. */
  private line: Promise<void> = Promise.resolve();

  constructor(
    private readonly settings: ProgramHost,
    private readonly request: ProgramRequest,
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.settle = (error) => (error ? reject(error) : resolve());
      const body = Buffer.from(JSON.stringify(this.request));
      this.stream = this.ask(PROGRAM_PATHS.open, 'POST', {
        'content-type': 'application/json',
        'content-length': String(body.length),
      });
      this.stream.once('error', () => this.end('program_unavailable'));
      this.stream.once('response', (answer) => void this.listen(answer));
      this.stream.end(body);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.program || this.ended) throw new Error('Not connected');
    const bytes = Buffer.from(serializeMessage(message));
    const sent = this.line.then(async () => {
      for (let at = 0; at < bytes.length; at += CHUNK_BYTES) {
        await this.deliver(bytes.subarray(at, at + CHUNK_BYTES));
      }
    });
    this.line = sent.catch(() => undefined);
    return sent;
  }

  /** Resolves once the program has ended, as for one that runs here. */
  async close(): Promise<void> {
    if (this.ended) return;
    if (!this.program) return this.end();
    const { onclose } = this;
    let timer: NodeJS.Timeout | undefined;
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      this.onclose = () => {
        resolve();
        onclose?.();
      };
      this.write('DELETE').then(
        (status) => status === 204 || this.end(),
        () => this.end(),
      );
    });
    clearTimeout(timer);
    this.end();
  }

  private ask(
    path: string,
    method: string,
    headers: Record<string, string>,
    keep = false,
  ): ClientRequest {
    const { url, token }: RunHostTarget = this.settings.host;
    const target = new URL(path, url);
    const secure = target.protocol === 'https:';
    const request = (secure ? requestHttps : requestHttp)(target, {
      method,
      agent: keep && agents[secure ? 'https:' : 'http:'],
      headers: { ...headers, authorization: `Bearer ${token}` },
    });
    request.setNoDelay(true);
    return request;
  }

  private async listen(answer: IncomingMessage): Promise<void> {
    if (answer.statusCode !== 200) return this.end(await readRefusal(answer));
    /** The host applies the server's own limit. This one only guards against a broken stream. */
    const maxBytes = 2 * (this.request.maxBufferSize ?? STDIO_DEFAULT_MAX_BUFFER_SIZE);
    const read = createLineReader(maxBytes, (line) => this.take(line));
    answer.on('data', (chunk: Buffer) => {
      this.heardAt = Date.now();
      try {
        read(chunk);
      } catch {
        this.end('program_gone');
      }
    });
    answer.on('error', () => undefined);
    answer.once('close', () => this.end());
  }

  private take(line: string): void {
    const value: unknown = JSON.parse(line);
    if (!this.program) return this.open(z.object({ program: z.string() }).parse(value).program);
    let message: JSONRPCMessage;
    try {
      message = parseJSONRPCMessage(value);
    } catch {
      return this.onerror?.(new Error('The program wrote something that is not a message'));
    }
    try {
      this.onmessage?.(message);
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error('A message was not taken'));
    }
  }

  private open(program: string): void {
    this.program = program;
    this.spokeAt = Date.now();
    this.timer = setInterval(() => this.check(), this.settings.programPingMs);
    this.timer.unref();
    this.settle?.();
  }

  private check(): void {
    const { programPingMs, programIdleMs } = this.settings;
    const now = Date.now();
    if (now - this.heardAt > programIdleMs) return this.end('program_gone');
    if (now - this.spokeAt < programPingMs / 2) return;
    /** One that does not arrive is no loss: the host allows for some. */
    this.write('POST').then(
      (status) => status === 410 && this.end('program_gone'),
      () => undefined,
    );
  }

  /** Writes to the program. After a failure it is asked once more, which cannot write it twice. */
  private async deliver(bytes: Buffer): Promise<void> {
    const step = ++this.step;
    for (let left = 2; left > 0 && !this.ended; left--) {
      const status = await this.write('POST', bytes, step).catch(() => 502);
      if (status === 202) return;
      if (status < 500) break;
    }
    /** A message that arrived in part cannot be followed by another. */
    this.end('program_gone');
    throw new ProgramError('program_gone', this.request.server);
  }

  private write(method: string, bytes: Buffer = Buffer.alloc(0), step?: number): Promise<number> {
    this.spokeAt = Date.now();
    return new Promise((resolve, reject) => {
      const headers = {
        'content-type': 'application/octet-stream',
        'content-length': String(bytes.length),
        [PROGRAM_HEADER]: this.program ?? '',
        ...(step != null && { [PROGRAM_STEP_HEADER]: String(step) }),
      };
      const request = this.ask(PROGRAM_PATHS.messages, method, headers, true);
      request.setTimeout(this.settings.programIdleMs, () => request.destroy(new Error('timeout')));
      request.once('error', reject);
      request.once('response', (answer) => {
        answer.resume();
        answer.once('error', reject);
        answer.once('end', () => resolve(answer.statusCode ?? 502));
      });
      request.end(bytes);
    });
  }

  private end(failure?: ProgramFailure): void {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this.timer);
    this.stream?.destroy();
    const { server } = this.request;
    const error = new ProgramError(failure ?? 'program_gone', server);
    if (failure) {
      logger.warn(`[agent host] ${error.message}`, { code: failure });
      this.onerror?.(error);
    }
    this.settle?.(error);
    this.onclose?.();
  }
}

/**
 * Starts the programs of MCP servers in the agent host. Without one they run in this process, and
 * there is nothing to hand in.
 */
export function createProgramStarter(settings?: ProgramHost): ProgramStarter | undefined {
  if (!settings) return;
  return ({ serverName, user, server, values }: ProgramStart) =>
    new RemoteProgram(settings, {
      server: serverName,
      ...(user?.id && {
        person: { userId: user.id, ...(user.tenantId && { tenantId: user.tenantId }) },
      }),
      values,
      ...(server.maxBufferSize != null && { maxBufferSize: server.maxBufferSize }),
    });
}
