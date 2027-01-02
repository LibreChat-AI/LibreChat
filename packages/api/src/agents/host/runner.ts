import { logger, tenantStorage } from '@librechat/data-schemas';
import type { MCPOptions } from 'librechat-data-provider';
import type { IUser } from '@librechat/data-schemas';
import type { ProgramServer } from '~/mcp/programs/server';
import type { RunHostSettings } from './settings';
import type { ProgramRequest } from './program';
import type { StdioOptions } from '~/mcp/types';
import {
  fillProgram,
  namesAccount,
  isStdioOptions,
  readSignInNames,
  readProgramParameters,
} from '~/mcp/program';
import { createProgramServer, ProgramRefusal } from '~/mcp/programs/server';
import { getSafeErrorMetadata } from '~/utils/errors';
import { programSchema } from './program';

export interface ProgramRunnerDependencies {
  /** The MCP servers of librechat.yaml and of plugins, as they are written there. */
  servers: () => Readonly<Record<string, MCPOptions>>;
  findUser: (userId: string) => Promise<IUser | null>;
}

export type ProgramRunner = ProgramServer;

const sameNames = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((name) => right.includes(name));

/** Runs the programs of MCP servers (`type: stdio`) for web processes. */
export function createProgramRunner(
  {
    tokens,
    programPingMs,
    programIdleMs,
  }: Pick<RunHostSettings, 'tokens' | 'programPingMs' | 'programIdleMs'>,
  { servers, findUser }: ProgramRunnerDependencies,
): ProgramRunner {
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

  return createProgramServer({
    keys: tokens,
    pingMs: programPingMs,
    idleMs: programIdleMs,
    schema: programSchema,
    prepare: async (request) => ({ parameters: readProgramParameters(await resolve(request)) }),
    log: (message) => logger.info(`[agent host] ${message}`),
    warn: (message, details, error) =>
      void logger.warn(`[agent host] ${message}`, { ...details, ...getSafeErrorMetadata(error) }),
  });
}
