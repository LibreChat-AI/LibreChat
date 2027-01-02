import { readFileSync } from 'node:fs';
import { programServiceSchema, StdioOptionsSchema } from 'librechat-data-provider';
import type { ProgramServiceConfig } from 'librechat-data-provider';
import type { RunHostSettings } from '~/agents/host/settings';
import type { HostPrograms } from '~/agents/host/recovery';
import type { ProgramPlace } from '~/agents/host/program';
import type { ProgramStarter } from '~/mcp/types';
import type { ServiceRequest } from './service';
import { createProgramStarter, readHostPlace, RemoteProgram } from '~/agents/host/program';
import { createRemotePrograms } from '~/agents/host/recovery';

/** The name of the service as a place for programs. */
export const PROGRAM_SERVICE = 'program service';
/** `MCP_PROGRAMS` in the Compose files until somebody sets it. For now that means off. */
export const UNDECIDED = 'undecided';

export type Environment = Readonly<Record<string, string | undefined>>;

/** Read when it is first needed: the service may still be creating it while this process starts. */
function createTokenReader(file: string): () => string {
  let token = '';
  return () => {
    token ||= readFileSync(file, 'utf8').split('\n')[0].trim();
    if (!token) throw new Error('The token file of the program service is empty');
    return token;
  };
}

/**
 * The program service, or nothing where there is none. `config` is `mcpSettings.programs` of
 * librechat.yaml; the variables fill in what it leaves out, and `MCP_PROGRAMS=0` turns them off.
 */
export function readServicePlace(
  config: ProgramServiceConfig | undefined,
  env: Environment,
): ProgramPlace | undefined {
  const isOff = ['0', UNDECIDED].includes(env.MCP_PROGRAMS?.trim() ?? '');
  const url = isOff ? undefined : env.MCP_PROGRAMS_URL?.trim();
  if (!config && !url) return;
  const tokenFile = env.MCP_PROGRAMS_TOKEN_FILE?.trim();
  const settings = programServiceSchema.safeParse({
    ...(url && { url }),
    ...(tokenFile && { tokenFile }),
    ...config,
  });
  if (!settings.success) {
    throw new Error('Set MCP_PROGRAMS_URL to an address such as unix:/run/mcp-programs/socket');
  }
  const { tokenFile: file, ...place } = settings.data;
  return { ...place, name: PROGRAM_SERVICE, token: createTokenReader(file) };
}

/** Starts programs in the service, which gets the finished command and nothing else to read. */
export const createServiceStarter =
  (place: ProgramPlace): ProgramStarter =>
  ({ serverName, user, server, env, personal }) => {
    const { command, args, cwd, stderr, maxBufferSize } = server;
    const request: ServiceRequest = {
      server: serverName,
      command,
      pingMs: place.pingMs,
      idleMs: place.idleMs,
      ...(args && { args }),
      ...(stderr !== undefined && { stderr: StdioOptionsSchema.shape.stderr.parse(stderr) }),
      ...(env && { env }),
      ...(typeof cwd === 'string' && { cwd }),
      ...(personal && user?.id && { person: user.id }),
      ...(maxBufferSize != null && { maxBufferSize }),
    };
    return new RemoteProgram(place, request);
  };

/**
 * Chooses for the whole process where the programs of MCP servers run: in the program service, else
 * in the agent host, else in this process, for which there is nothing to hand in. While the chosen
 * place is away they do not run at all.
 */
export function placePrograms(
  config: ProgramServiceConfig | undefined,
  host?: Pick<RunHostSettings, 'host' | 'programPingMs' | 'programIdleMs'>,
  env: Environment = process.env,
): HostPrograms | undefined {
  const service = readServicePlace(config, env);
  if (service) return createRemotePrograms(service, createServiceStarter(service));
  if (!host) return;
  const place = readHostPlace(host);
  return createRemotePrograms(place, createProgramStarter(place));
}
