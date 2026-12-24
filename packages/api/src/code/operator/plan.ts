import {
  AgentCapabilities,
  STATEFUL_CODE_ENVIRONMENTS,
  defaultAgentCapabilities,
} from 'librechat-data-provider';
import type {
  CodeEnvironmentUserConfigSchema,
  agentsEndpointSchema,
} from 'librechat-data-provider';
import type { z } from 'zod';
import type { SessionValues } from './edit';
import { normalizeCodeBaseURL } from '../url';

export const ACCESS_LIMITS = ['look', 'edit', 'run'] as const;
export type AccessLimit = (typeof ACCESS_LIMITS)[number];
/** librechat.yaml as an admin writes it, before the schema fills in defaults. */
export type AgentSettings = NonNullable<z.input<typeof agentsEndpointSchema>>;
export interface WrittenConfig {
  endpoints?: { agents?: AgentSettings };
}
export type Sessions = NonNullable<AgentSettings['statefulCodeSessions']>;
export type Plane = NonNullable<Sessions['environments']>[number];
type Permissions = NonNullable<CodeEnvironmentUserConfigSchema['permissions']>;

export interface SetupChoices {
  baseURL: string;
  /** LibreChat's public address, or undefined when computers connect with a pairing code only. */
  instance?: string;
  /** Omitted keeps the rules the file already has. */
  limit?: AccessLimit;
}

const DEFAULT_TOKEN_ENV = 'CODE_BRIDGE_ADMIN_TOKEN';
const DEFAULT_PLANE_ID = 'personal-computers';

type PermissionField = NonNullable<Permissions['fileWrite']>;

function denied(): PermissionField {
  return { allowed: ['deny'], default: 'deny' };
}

function owned(): PermissionField {
  return { allowed: ['ask', 'allow', 'deny'], default: 'ask' };
}

function permissionsFor(limit: AccessLimit): Permissions {
  return {
    fileWrite: limit === 'look' ? denied() : owned(),
    commandExecution: limit === 'run' ? owned() : denied(),
  };
}

function permits(field?: { allowed: readonly string[] }): boolean {
  return field == null || field.allowed.some((decision) => decision !== 'deny');
}

/** The most a person's computer may do under the rules in the file. */
export function readLimit(plane?: Plane): AccessLimit {
  const permissions = plane?.configSchema?.permissions;
  if (permits(permissions?.commandExecution)) return 'run';
  return permits(permissions?.fileWrite) ? 'edit' : 'look';
}

/** The environment people's own computers are registered under. */
export function findPlane(sessions?: Sessions): Plane | undefined {
  return sessions?.environments?.find(
    (plane) =>
      plane.type === 'attached' &&
      plane.owner !== 'principal' &&
      plane.pairing?.allowPrincipalWorkers === true,
  );
}

/** What agents need to work on a connected computer, and Settings to show it. */
const NEEDED: string[] = [AgentCapabilities.execute_code, AgentCapabilities.stateful_code_sessions];

export function missingCapabilities(written?: readonly string[]): string[] {
  const current = new Set<string>(written ?? defaultAgentCapabilities);
  return NEEDED.filter((capability) => !current.has(capability));
}

/** Listing any capability replaces LibreChat's own list, so a new list starts from that one. */
export function planCapabilities(written?: readonly string[]): string[] {
  return [...(written ?? defaultAgentCapabilities), ...missingCapabilities(written)];
}

function freeId(environments: readonly { id?: unknown }[]): string {
  const ids = new Set(environments.map(({ id }) => id));
  let id = DEFAULT_PLANE_ID;
  for (let count = 2; ids.has(id); count += 1) id = `${DEFAULT_PLANE_ID}-${count}`;
  return id;
}

/** The address in the file when it changes, which leaves computers connected there behind. */
export function replacedAddress(
  written: Sessions | undefined,
  baseURL: string,
): string | undefined {
  const current = findPlane(written)?.baseURL;
  if (current == null || normalizeCodeBaseURL(current) === normalizeCodeBaseURL(baseURL))
    return undefined;
  return current;
}

/**
 * The settings the file should hold for these choices. `written` is the block as written, without
 * schema defaults, so nothing the admin did not choose is added to it.
 */
export function planSessions(written: Sessions | undefined, choices: SetupChoices): SessionValues {
  const environments = written?.environments ?? [];
  const current = findPlane(written);
  const base: Plane = current ?? {
    id: freeId(environments),
    name: 'Personal computers',
    type: 'attached',
    baseURL: choices.baseURL,
    owner: 'deployment',
    pairing: { allowPrincipalWorkers: true, tokenEnv: DEFAULT_TOKEN_ENV },
  };
  const plane: Plane = {
    ...base,
    ...(replacedAddress(written, choices.baseURL) != null && { baseURL: choices.baseURL }),
    ...(choices.limit != null &&
      (current == null || readLimit(current) !== choices.limit) && {
        configSchema: { ...base.configSchema, permissions: permissionsFor(choices.limit) },
      }),
  };
  const workers = written?.principalWorkers;
  const setup = workers?.browserSetup;
  const browserSetup =
    choices.instance != null
      ? { ...setup, enabled: true, instance: choices.instance }
      : setup != null && (setup.enabled === true ? { ...setup, enabled: false } : setup);
  const { maxPerUser, ...policy } = workers ?? {};
  const principalWorkers = {
    ...policy,
    enabled: true,
    /** Zero turns enrollment off; without the setting LibreChat's own limit applies. */
    ...(maxPerUser != null && maxPerUser > 0 && { maxPerUser }),
    ...(browserSetup && { browserSetup }),
  };
  return {
    /** The block limits workspace sharing as soon as it exists, so a new one allows every scope. */
    ...(written ?? { allowedEnvironments: [...STATEFUL_CODE_ENVIRONMENTS] }),
    principalWorkers,
    environments:
      current == null
        ? [...environments, plane]
        : environments.map((entry) => (entry === current ? plane : entry)),
  };
}
