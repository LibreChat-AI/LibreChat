import express from 'express';
import { request as requestHttp } from 'node:http';
import { logger, tenantStorage } from '@librechat/data-schemas';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { MCPOptions } from 'librechat-data-provider';
import type { Request, Response, Router } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { ProgramFailure, ProgramRequest } from './program';
import type { RunHostSettings } from './settings';
import type { StdioOptions } from '~/mcp/types';
import {
  fillProgram,
  namesAccount,
  isStdioOptions,
  readSignInNames,
  readProgramParameters,
} from '~/mcp/program';
import { PROGRAM_HEADER, PROGRAM_PATHS, PROGRAM_STEP_HEADER, programSchema } from './program';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createLineReader } from './lines';

/** Marks a message that another replica passed on, which goes no further. */
const PASSED_HEADER = 'x-librechat-program-passed';

export interface ProgramRunnerDependencies {
  /** The MCP servers of librechat.yaml and of plugins, as they are written there. */
  servers: () => Readonly<Record<string, MCPOptions>>;
  findUser: (userId: string) => Promise<IUser | null>;
}

export interface ProgramRunner {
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
class ProgramRefusal extends Error {
  constructor(
    readonly status: number,
    readonly code: ProgramFailure,
  ) {
    super(`A program was refused (${code})`);
  }
}

const sameNames = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((name) => right.includes(name));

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
function createProgramNames(tokens: readonly string[]) {
  const sign = (token: string, text: string): Buffer =>
    createHmac('sha256', createHmac('sha256', token).update('librechat:program:v1').digest())
      .update(text)
      .digest();
  return {
    write: (id: string, address: string): string => {
      const text = `${id}.${Buffer.from(address).toString('base64url')}`;
      return `${text}.${sign(tokens[0], text).toString('base64url')}`;
    },
    read: (name: string): { id: string; address: string } | undefined => {
      const [id, address = '', signature = ''] = name.split('.');
      const given = Buffer.from(signature, 'base64url');
      const isSigned = tokens
        .map((token) => sign(token, `${id}.${address}`))
        .some((own) => own.length === given.length && timingSafeEqual(own, given));
      return isSigned ? { id, address: Buffer.from(address, 'base64url').toString() } : undefined;
    },
  };
}

/** Runs the programs of MCP servers (`type: stdio`) for web processes. */
export function createProgramRunner(
  {
    tokens,
    programPingMs,
    programIdleMs,
  }: Pick<RunHostSettings, 'tokens' | 'programPingMs' | 'programIdleMs'>,
  { servers, findUser }: ProgramRunnerDependencies,
): ProgramRunner {
  const names = createProgramNames(tokens);
  const programs = new Map<string, Program>();
  let stopped = false;

  /** What to run, from this process's own settings and only with values that they name. */
  async function resolve({ server, person, values }: ProgramRequest): Promise<StdioOptions> {
    const known = servers();
    const declared = Object.prototype.hasOwnProperty.call(known, server)
      ? known[server]
      : undefined;
    if (!declared || !isStdioOptions(declared)) throw new ProgramRefusal(404, 'unknown_program');
    const listed = Object.keys(declared.customUserVars ?? {});
    const saved = Object.keys(values.saved ?? {});
    if (
      !sameNames(Object.keys(values.signIn), readSignInNames(declared)) ||
      saved.some((name) => !listed.includes(name))
    ) {
      throw new ProgramRefusal(409, 'program_settings_differ');
    }
    if (!person || !namesAccount(declared)) return fillProgram(declared, values);
    const { userId, tenantId } = person;
    const user = await tenantStorage.run({ tenantId, userId }, async () => findUser(userId));
    if (!user) throw new ProgramRefusal(403, 'program_person_unavailable');
    return fillProgram(declared, values, Object.assign({}, user, { id: userId }));
  }

  const refuse = (res: Response, status: number, code: string): void =>
    void res.status(status).json({ error: { code } });

  async function run(req: Request, res: Response, request: ProgramRequest): Promise<void> {
    let left = false;
    let program: Program | undefined = undefined;
    /** The web process went away, however far this is. */
    res.once('close', () => {
      left = true;
      void program?.stop();
    });
    const options = await resolve(request);
    if (left || stopped) return refuse(res, 503, 'program_unavailable');

    const { maxBufferSize } = request;
    const transport = new StdioClientTransport({
      ...readProgramParameters(options),
      ...(maxBufferSize != null && { maxBufferSize }),
    });
    const id = randomUUID();
    let timer: NodeJS.Timeout | undefined = undefined;
    let ending: Promise<void> | undefined;
    const report = (error: unknown): void => {
      logger.warn('[agent host] An MCP program did not take a message', {
        server: request.server,
        ...getSafeErrorMetadata(error),
      });
    };
    const stop = (): Promise<void> => {
      ending ??= (async () => {
        clearInterval(timer);
        await transport.close().catch(report);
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
      if (Date.now() - own.seenAt > programIdleMs) return void stop();
      res.write('\n');
    }, programPingMs);
  }

  async function open(req: Request, res: Response): Promise<void> {
    const parsed = programSchema.safeParse(req.body);
    if (!parsed.success) return refuse(res, 400, 'invalid_program_request');
    if (stopped) return refuse(res, 503, 'program_unavailable');
    const { server } = parsed.data;
    try {
      await run(req, res, parsed.data);
    } catch (error) {
      const refusal =
        error instanceof ProgramRefusal ? error : new ProgramRefusal(502, 'program_not_started');
      const { status, code } = refusal;
      logger.warn('[agent host] An MCP program was not started', {
        server,
        code,
        ...getSafeErrorMetadata(error),
      });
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
        timeout: programIdleMs,
        headers: {
          authorization: `Bearer ${tokens[0]}`,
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
