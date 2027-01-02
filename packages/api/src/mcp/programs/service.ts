import { z } from 'zod';
import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Express, RequestHandler } from 'express';
import type { StdioOptions } from '~/mcp/types';
import type { ProgramCommand } from './launch';
import type { ProgramServer } from './server';
import type { Places } from './places';
import { createProgramServer } from './server';
import { readLaunch } from './launch';

/** Starts a program: the finished command, for this service has no settings of LibreChat. */
export interface ServiceRequest extends ProgramCommand {
  server: string;
  stderr?: StdioOptions['stderr'];
  /** Set where the program runs with values of one person. */
  person?: string;
  maxBufferSize?: number;
  pingMs: number;
  idleMs: number;
}

const requestSchema: z.ZodType<ServiceRequest> = z.object({
  server: z.string().min(1),
  person: z.string().min(1).optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
  // Only standard descriptors have the same meaning across processes. Others belong to the service.
  stderr: z
    .union([z.enum(['pipe', 'ignore', 'inherit']), z.number().int().min(0).max(2)])
    .optional(),
  maxBufferSize: z.number().int().positive().optional(),
  pingMs: z.number().int().positive(),
  idleMs: z.number().int().positive(),
});

export interface ProgramServiceOptions {
  /** The SHA-256 of each token that is accepted, in hexadecimal digits. */
  verifiers: readonly string[];
  places: Places;
  /** Groups that every program is in, see `readLaunch`. */
  groups?: readonly number[];
  warn: (message: string) => void;
}

/** Lets only the holder of a token pass. This service knows no token, only what it hashes to. */
function requireToken(verifiers: readonly string[]): RequestHandler {
  const known = verifiers.map((verifier) => Buffer.from(verifier, 'hex'));
  return (req, res, next) => {
    const [, token = ''] = /^Bearer (.+)$/.exec(req.header('authorization') ?? '') ?? [];
    const given = createHash('sha256').update(token).digest();
    const matches = known.filter((own) => timingSafeEqual(own, given));
    if (matches.length > 0) return next();
    res.status(401).json({ error: { code: 'unauthorized' } });
  };
}

/** Runs the programs of MCP servers, each as a user and in a folder of its own. */
export function createProgramService({ verifiers, places, groups, warn }: ProgramServiceOptions): {
  app: Express;
  stop: ProgramServer['stop'];
} {
  const { router, stop } = createProgramServer<ServiceRequest>({
    keys: verifiers,
    pingMs: 15_000,
    idleMs: 45_000,
    schema: requestSchema,
    log: warn,
    prepare: async ({ server, person, command, args, env, cwd, stderr, pingMs, idleMs }) => {
      const place = await places.enter(server, person);
      const release = () => places.leave(server, person);
      try {
        const parameters = readLaunch({ command, args, env, cwd }, place, groups);
        if (stderr !== undefined) parameters.stderr = stderr;
        return { parameters, pingMs, idleMs, release };
      } catch (error) {
        await release();
        throw error;
      }
    },
    /** Without the text of the error, which can quote what the program was given. */
    warn: (message, { server, code }, error) => {
      const type = error instanceof Error ? error.name : typeof error;
      warn(`${message}: ${JSON.stringify({ server, code, type })}`);
    },
  });
  const app = express();
  app.disable('x-powered-by');
  app.get(['/livez', '/readyz'], (_req, res) => void res.json({ status: 'ok' }));
  app.use(requireToken(verifiers), router);
  return { app, stop };
}
