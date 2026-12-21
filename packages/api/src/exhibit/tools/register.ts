import { createHash } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import {
  Permissions,
  PermissionTypes,
  AgentCapabilities,
  EXHIBITS_CONFIG_KEY,
} from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { z } from 'zod';
import type { ArtifactToolDeps, ArtifactToolRun } from './run';
import type { CheckAccessParams } from '~/middleware/access';
import type { ArtifactChannel } from './display';
import type { ServerRequest } from '~/types';
import {
  createArtifactSchema,
  updateArtifactSchema,
  artifactGuideSchema,
  builtArtifactGuideSchema,
  createBuiltArtifactSchema,
  listArtifactsSchema,
  inspectArtifactSchema,
  readArtifactSchema,
  CREATE_ARTIFACT_DESCRIPTION,
  CREATE_BUILT_ARTIFACT_DESCRIPTION,
  UPDATE_ARTIFACT_DESCRIPTION,
  ARTIFACT_GUIDE_DESCRIPTION,
  INSPECT_ARTIFACT_DESCRIPTION,
  LIST_ARTIFACTS_DESCRIPTION,
  READ_ARTIFACT_DESCRIPTION,
} from './schema';
import {
  CREATE_ARTIFACT,
  UPDATE_ARTIFACT,
  ARTIFACT_GUIDE,
  LIST_ARTIFACTS,
  READ_ARTIFACT,
  INSPECT_ARTIFACT,
} from './names';
import { checkAccessWithRequestCache } from '~/middleware/access';
import { createArtifact, updateArtifact } from './write';
import { getSafeErrorMetadata } from '~/utils/errors';
import { listArtifacts, readArtifact } from './read';
import { toToolParameters } from '~/tools/schema';
import { buildSettingsOf } from '../builder';
import { inspectArtifact } from './inspect';
import { artifactGuide } from './guide';

/** Stands for all artifact tools in an agent's `tools`. */
export const ARTIFACT_TOOLS_MARKER: AgentCapabilities.artifact_tools =
  AgentCapabilities.artifact_tools;

type RunOf = (runtime: unknown, input: unknown) => ArtifactToolRun;

interface ArtifactToolSpec {
  definition: LCTool;
  permissions: Permissions[];
  create: (deps: ArtifactToolDeps, runOf: RunOf) => StructuredToolInterface;
}

/** Keeps the schema, the arguments of `run` and the definition the model sees in step. */
function define<S extends z.ZodObject>(spec: {
  name: string;
  description: string;
  schema: S;
  permissions?: Permissions[];
  run: (
    deps: ArtifactToolDeps,
    run: ArtifactToolRun,
    args: z.output<S>,
  ) => string | Promise<string>;
}): ArtifactToolSpec {
  const { name, description, schema, permissions = [], run } = spec;
  return {
    permissions: [Permissions.USE, ...permissions],
    definition: {
      name,
      description,
      parameters: toToolParameters(schema) as LCTool['parameters'],
      /** A call from code would pass by the argument filters and the approval of tool calls. */
      allowed_callers: ['direct'],
    },
    create: (deps, runOf) =>
      tool(async (input: z.output<S>, runtime) => run(deps, runOf(runtime, input), input), {
        name,
        description,
        schema,
      }),
  };
}

/** The tools that are the same whether or not artifacts can be built. */
const OTHERS = [
  define({
    name: UPDATE_ARTIFACT,
    description: UPDATE_ARTIFACT_DESCRIPTION,
    schema: updateArtifactSchema,
    run: updateArtifact,
  }),
  define({
    name: READ_ARTIFACT,
    description: READ_ARTIFACT_DESCRIPTION,
    schema: readArtifactSchema,
    run: readArtifact,
  }),
  define({
    name: LIST_ARTIFACTS,
    description: LIST_ARTIFACTS_DESCRIPTION,
    schema: listArtifactsSchema,
    run: listArtifacts,
  }),
  define({
    name: INSPECT_ARTIFACT,
    description: INSPECT_ARTIFACT_DESCRIPTION,
    schema: inspectArtifactSchema,
    run: inspectArtifact,
  }),
];

type ArtifactToolSpecs = ReadonlyMap<string, ArtifactToolSpec>;

const setOf = (create: ArtifactToolSpec, guide: ArtifactToolSpec): ArtifactToolSpecs =>
  new Map([create, ...OTHERS, guide].map((spec) => [spec.definition.name, spec]));

const PLAIN_SPECS = setOf(
  define({
    name: CREATE_ARTIFACT,
    description: CREATE_ARTIFACT_DESCRIPTION,
    schema: createArtifactSchema,
    permissions: [Permissions.CREATE],
    run: createArtifact,
  }),
  define({
    name: ARTIFACT_GUIDE,
    description: ARTIFACT_GUIDE_DESCRIPTION,
    schema: artifactGuideSchema,
    run: (_deps, _run, args) => artifactGuide(args),
  }),
);

/** Where React artifacts can be built, a model is told of them. */
const BUILT_SPECS = setOf(
  define({
    name: CREATE_ARTIFACT,
    description: CREATE_BUILT_ARTIFACT_DESCRIPTION,
    schema: createBuiltArtifactSchema,
    permissions: [Permissions.CREATE],
    run: createArtifact,
  }),
  define({
    name: ARTIFACT_GUIDE,
    description: ARTIFACT_GUIDE_DESCRIPTION,
    schema: builtArtifactGuideSchema,
    run: (_deps, _run, args) => artifactGuide(args),
  }),
);

const specsFor = (config: AppConfig | undefined): ArtifactToolSpecs =>
  buildSettingsOf(config).enabled ? BUILT_SPECS : PLAIN_SPECS;

/** The tool that the model was offered, also if the setting has changed since. */
const findOffered = (
  name: string,
  offered: LCTool | undefined,
  config: AppConfig | undefined,
): ArtifactToolSpec | undefined =>
  [specsFor(config), BUILT_SPECS, PLAIN_SPECS]
    .map((specs) => specs.get(name))
    .find((spec) => spec !== undefined && spec.definition.description === offered?.description);

/** Without an origin an artifact could be stored and never shown, so there are no tools. */
export function isArtifactToolsConfigured(
  config: Pick<AppConfig, 'exhibits'> | undefined,
): boolean {
  const exhibits = config?.[EXHIBITS_CONFIG_KEY];
  return exhibits?.enabled === true && Boolean(exhibits.origin?.url?.trim());
}

type RoleAccess = Pick<CheckAccessParams, 'getRoleByName'> & {
  req?: object;
  user?: CheckAccessParams['user'] | null;
};

/** A check that fails to run offers nothing. */
async function isAllowed(
  { user, req, getRoleByName }: RoleAccess,
  permissions: Permissions[],
  logger: ArtifactToolDeps['logger'],
): Promise<boolean> {
  if (!user) {
    return false;
  }
  try {
    const permissionType = PermissionTypes.ARTIFACTS;
    return await checkAccessWithRequestCache({
      req,
      user,
      permissionType,
      permissions,
      getRoleByName,
    });
  } catch (error) {
    logger.error('[exhibit] Role permission check failed', getSafeErrorMetadata(error));
    return false;
  }
}

/**
 * Expands the marker into the tools this person's role may use. A name that is already taken
 * stays with its owner; `toolNames` lists what was added, so that options set on the marker
 * apply to these tools and to no other of the same name.
 */
export async function registerArtifactTools({
  toolRegistry,
  toolDefinitions = [],
  config,
  logger,
  ...access
}: RoleAccess & {
  /** Decides about the kinds of artifact that are offered. */
  config?: AppConfig;
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
  logger: ArtifactToolDeps['logger'];
}): Promise<{ toolDefinitions: LCTool[]; toolNames: string[] }> {
  const taken = new Set(toolDefinitions.map(({ name }) => name));
  /** One read for all tools: the first read of a role may create it, and a second would collide. */
  let role: ReturnType<typeof access.getRoleByName> | undefined;
  const shared: RoleAccess = {
    ...access,
    getRoleByName: (...args) => (role ??= access.getRoleByName(...args)),
  };
  const offered = await Promise.all(
    Array.from(specsFor(config).values(), async ({ definition, permissions }) => {
      const isTaken = taken.has(definition.name) || toolRegistry?.has(definition.name) === true;
      return !isTaken && (await isAllowed(shared, permissions, logger)) ? [definition] : [];
    }),
  );
  const added = offered.flat();
  for (const definition of added) {
    toolRegistry?.set(definition.name, definition);
  }
  return {
    toolDefinitions: [...toolDefinitions, ...added],
    toolNames: added.map(({ name }) => name),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const textOf = (source: unknown, key: string): string | undefined => {
  const value = isRecord(source) ? source[key] : undefined;
  return typeof value === 'string' && value !== '' ? value : undefined;
};

/** The run of the subagent a call is in. It keeps its id when it goes on after an approval. */
function childRunOf(configurable: unknown): string | undefined {
  const context = isRecord(configurable) ? configurable.executionContext : undefined;
  const ancestry = isRecord(context) ? context.ancestry : undefined;
  return Array.isArray(ancestry)
    ? textOf(ancestry[ancestry.length - 1], 'subagentRunId')
    : undefined;
}

/**
 * What the executor passes next to the arguments. A subagent has a run and a thread of its own,
 * so the ids of the person's chat come from the request body it inherits.
 *
 * The key recognises a call that a resumed run executes again. Some providers number their calls
 * from zero in every turn, so the id of the call is not enough: the key also holds the person,
 * the response message, the agent and its run as a subagent, since several can answer in one
 * message, the tool and its arguments. Without an id there is no key.
 */
function readRuntime(
  runtime: unknown,
  call: { userId: string; agentId?: string; name: string; input: unknown },
) {
  const toolCall = isRecord(runtime) ? runtime.toolCall : undefined;
  const metadata = isRecord(runtime) ? runtime.metadata : undefined;
  const configurable = isRecord(runtime) ? runtime.configurable : undefined;
  const body = isRecord(configurable) ? configurable.requestBody : undefined;
  const idOf = (bodyKey: string, runKey: string) =>
    textOf(body, bodyKey) ?? textOf(metadata, runKey) ?? textOf(configurable, runKey);

  const messageId = idOf('messageId', 'run_id');
  const toolCallId = textOf(runtime, 'toolCallId') ?? textOf(toolCall, 'id');
  const identity = JSON.stringify([
    call.userId,
    messageId,
    call.agentId,
    childRunOf(configurable),
    toolCallId,
    call.name,
    call.input,
  ]);
  return {
    key: messageId && toolCallId ? createHash('sha256').update(identity).digest('hex') : undefined,
    origin: { messageId, toolCallId, conversationId: idOf('conversationId', 'thread_id') },
    signal: isRecord(runtime) && runtime.signal instanceof AbortSignal ? runtime.signal : undefined,
  };
}

export interface ArtifactToolLoaderDeps extends ArtifactToolDeps {
  getRoleByName: CheckAccessParams['getRoleByName'];
  /** Whether a capability is in the request's enabled agent capabilities. */
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
}

export type ArtifactToolFactory = () => Promise<StructuredToolInterface | null>;

/**
 * The tool loader's dispatch for artifact tools. It answers null for a name whose definition in
 * the run's registry is not ours. Everything that decided about offering the tool is checked
 * again when it is about to run, because settings and roles can change during a run.
 */
export function createArtifactToolResolver({
  getRoleByName,
  checkCapability,
  ...deps
}: ArtifactToolLoaderDeps): (params: {
  tool: string;
  req?: ServerRequest;
  /** The executing agent. */
  agent?: { id?: string; model?: string | null } | null;
  toolRegistry?: LCToolRegistry;
  channel?: ArtifactChannel;
}) => ArtifactToolFactory | null {
  return ({ tool: name, req, agent, toolRegistry, channel }) => {
    const spec = findOffered(name, toolRegistry?.get(name), req?.config);
    if (!spec) {
      return null;
    }
    return async () => {
      const { user, config } = req ?? {};
      if (!req || !user?.id || !config || !isArtifactToolsConfigured(config)) {
        return null;
      }
      const [isEnabled, isPermitted] = await Promise.all([
        checkCapability(req, ARTIFACT_TOOLS_MARKER),
        /** Without the request, so that no earlier answer is reused. */
        isAllowed({ user, getRoleByName }, spec.permissions, deps.logger),
      ]);
      if (!isEnabled || !isPermitted) {
        return null;
      }
      const { id, role = '', tenantId, idOnTheSource = null } = user;
      const caller = { config, user: { id, role, tenantId, idOnTheSource } };
      return spec.create(deps, (runtime, input) => {
        const { key, origin, signal } = readRuntime(runtime, {
          userId: id,
          agentId: agent?.id,
          name,
          input,
        });
        const model = agent?.model ?? undefined;
        const made = { by: 'model' as const, model, agentId: agent?.id, ...origin };
        return { caller, signal, channel, call: { key, origin: made } };
      });
    };
  };
}
