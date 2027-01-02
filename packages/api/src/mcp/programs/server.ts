import express from 'express';
import { request as requestHttp } from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/client';
import type { StdioServerParameters } from '@modelcontextprotocol/client/stdio';
import type { Request, Response, Router } from 'express';
import type { ZodType } from 'zod';
import type { ProgramFailure } from './wire';
import { PROGRAM_HEADER, PROGRAM_PATHS, PROGRAM_STEP_HEADER } from './wire';
import { createStdioTransport } from './stdio';
import { createLineReader } from './lines';

/** Marks a message that another replica passed on, which goes no further. */
const PASSED_HEADER = 'x-librechat-program-passed';

/** A program that can be started now. */
export interface PreparedProgram {
  parameters: StdioServerParameters;
  /** Instead of the times of the server. */
  pingMs?: number;
  idleMs?: number;
  /** Called once: when the program has ended, or when it does not start after all. */
  release?: () => Promise<void>;
}

export interface ProgramServerOptions<T> {
  /** Sign the names of programs. The first signs, all are accepted. */
  keys: readonly string[];
  /** How often either side says that it is there. */
  pingMs: number;
  /** After how long without a sign of the web process a program ends. */
  idleMs: number;
  schema: ZodType<T>;
  prepare: (request: T) => Promise<PreparedProgram>;
  log: (message: string) => void;
  warn: (message: string, details: { server: string; code?: string }, error: unknown) => void;
}

export interface ProgramServer {
  /** For holders of the service token only. */
  router: Router;
  /** Ends every program, and starts no more. */
  stop: () => Promise<void>;
}

interface Program {
  /** The last piece that was written to it. */
  step: number;
  seenAt: number;
  write: (chunk: Buffer) => void;
  stop: () => Promise<void>;
}

/** A request this process does not start a program for. */
export class ProgramRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: ProgramFailure,
  ) {
    super(`A program was refused (${code})`);
  }
}

/** Where another replica reaches this one: the address that this very connection came in at. */
const addressOf = ({ socket }: Request): string => {
  const { localAddress = '', localPort } = socket;
  const host = localAddress.replace(/^::ffff:/, '');
  return `${host.includes(':') ? `[${host}]` : host}:${localPort}`;
};

/**
 * The names of programs: an id and the address of the replica that runs it, signed. No address
 * is connected to that a holder of the service token did not write.
 */
function createProgramNames(keys: readonly string[]) {
  const sign = (key: string, text: string): Buffer =>
    createHmac('sha256', createHmac('sha256', key).update('librechat:program:v1').digest())
      .update(text)
      .digest();
  return {
    write: (id: string, address: string): string => {
      const text = `${id}.${Buffer.from(address).toString('base64url')}`;
      return `${text}.${sign(keys[0], text).toString('base64url')}`;
    },
    read: (name: string): { id: string; address: string } | undefined => {
      const [id, address = '', signature = ''] = name.split('.');
      const given = Buffer.from(signature, 'base64url');
      const isSigned = keys
        .map((key) => sign(key, `${id}.${address}`))
        .some((own) => own.length === given.length && timingSafeEqual(own, given));
      return isSigned ? { id, address: Buffer.from(address, 'base64url').toString() } : undefined;
    },
  };
}

/** Runs programs for web processes, which reach each of them through any replica. */
export function createProgramServer<T extends { server: string; maxBufferSize?: number }>({
  keys,
  pingMs,
  idleMs,
  schema,
  prepare,
  log,
  warn,
}: ProgramServerOptions<T>): ProgramServer {
  const names = createProgramNames(keys);
  const programs = new Map<string, Program>();
  let stopped = false;

  const refuse = (res: Response, status: number, code: string): void =>
    void res.status(status).json({ error: { code } });

  async function run(req: Request, res: Response, request: T): Promise<void> {
    let left = false;
    let program: Program | undefined = undefined;
    /** The web process went away, however far this is. */
    res.once('close', () => {
      left = true;
      void program?.stop();
    });
    const { parameters, release, ...times } = await prepare(request);
    if (left || stopped) {
      await release?.();
      return refuse(res, 503, 'program_unavailable');
    }

    const { server, maxBufferSize } = request;
    const transport = createStdioTransport(
      server,
      {
        ...parameters,
        ...(maxBufferSize != null && { maxBufferSize }),
      },
      log,
    );
    const id = randomUUID();
    let timer: NodeJS.Timeout | undefined = undefined;
    let ending: Promise<void> | undefined;
    const report = (error: unknown): void => {
      warn('An MCP program did not take a message', { server }, error);
    };
    const stop = (): Promise<void> => {
      ending ??= (async () => {
        clearInterval(timer);
        await transport.close().catch(report);
        await release?.().catch(report);
        programs.delete(id);
        if (res.headersSent) res.end();
      })();
      return ending;
    };
    const own: Program = {
      stop,
      step: 0,
      seenAt: Date.now(),
      write: createLineReader(Infinity, (line) => {
        (async () => transport.send(deserializeMessage(line)))().catch(report);
      }),
    };
    program = own;
    programs.set(id, own);
    transport.onclose = () => void stop();
    transport.onmessage = (message) => void res.write(serializeMessage(message));
    /** Without its text, which can quote what the program wrote. */
    transport.onerror = () => {
      if (res.headersSent) res.write('{"fault":true}\n');
    };
    try {
      await transport.start();
    } catch (error) {
      await stop();
      throw error;
    }
    if (left || stopped) {
      await stop();
      return refuse(res, 503, 'program_unavailable');
    }
    res.status(200).set({
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
      /** nginx would hold the messages back until there are enough. */
      'x-accel-buffering': 'no',
    });
    res.write(`${JSON.stringify({ program: names.write(id, addressOf(req)) })}\n`);
    timer = setInterval(() => {
      if (Date.now() - own.seenAt > (times.idleMs ?? idleMs)) return void stop();
      res.write('\n');
    }, times.pingMs ?? pingMs);
  }

  async function open(req: Request, res: Response): Promise<void> {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return refuse(res, 400, 'invalid_program_request');
    if (stopped) return refuse(res, 503, 'program_unavailable');
    const { server } = parsed.data;
    try {
      await run(req, res, parsed.data);
    } catch (error) {
      const refusal =
        error instanceof ProgramRefusal ? error : new ProgramRefusal(502, 'program_not_started');
      const { status, code } = refusal;
      warn('An MCP program was not started', { server, code }, error);
      refuse(res, status, code);
    }
  }

  /** To the replica that runs the program: a load balancer sends each message to any of them. */
  function passOn(req: Request, res: Response, address: string): void {
    const { hostname, port } = new URL(`http://${address}`);
    const body: Buffer = req.body;
    const step = req.header(PROGRAM_STEP_HEADER);
    const next = requestHttp(
      {
        port,
        host: hostname.replace(/^\[|\]$/g, ''),
        path: PROGRAM_PATHS.messages,
        method: req.method,
        timeout: idleMs,
        headers: {
          authorization: req.header('authorization'),
          'content-type': 'application/octet-stream',
          'content-length': body.length,
          [PROGRAM_HEADER]: req.header(PROGRAM_HEADER),
          [PASSED_HEADER]: '1',
          ...(step && { [PROGRAM_STEP_HEADER]: step }),
        },
      },
      (answer) => {
        answer.resume();
        res.status(answer.statusCode ?? 502).end();
      },
    );
    next.once('timeout', () => next.destroy(new Error('timeout')));
    next.once('error', () => {
      if (!res.headersSent) refuse(res, 502, 'program_unavailable');
    });
    next.end(body);
  }

  async function take(req: Request, res: Response): Promise<void> {
    if (!Buffer.isBuffer(req.body)) req.body = Buffer.alloc(0);
    const name = names.read(req.header(PROGRAM_HEADER) ?? '');
    if (!name) return refuse(res, 403, 'invalid_program');
    const program = programs.get(name.id);
    if (!program) {
      if (req.header(PASSED_HEADER) || name.address === addressOf(req)) {
        return refuse(res, 410, 'program_gone');
      }
      return passOn(req, res, name.address);
    }
    program.seenAt = Date.now();
    if (req.method === 'DELETE') {
      await program.stop();
      return void res.status(204).end();
    }
    const step = Number(req.header(PROGRAM_STEP_HEADER) ?? 0);
    if (step > program.step + 1) return refuse(res, 410, 'program_gone');
    if (step === program.step + 1) {
      program.step = step;
      program.write(req.body);
    }
    res.status(202).end();
  }

  const router = express.Router();
  const bytes = express.raw({ type: () => true, limit: '1mb' });
  router.post(PROGRAM_PATHS.open, express.json({ limit: '1mb' }), open);
  router.post(PROGRAM_PATHS.messages, bytes, take);
  router.delete(PROGRAM_PATHS.messages, bytes, take);

  return {
    router,
    stop: async () => {
      stopped = true;
      await Promise.all([...programs.values()].map((program) => program.stop()));
    },
  };
}
