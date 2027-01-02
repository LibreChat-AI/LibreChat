import { createHash } from 'node:crypto';
import { tool } from '@librechat/agents/langchain/tools';
import {
  Constants,
  Permissions,
  PermissionTypes,
  AgentCapabilities,
  EXHIBITS_CONFIG_KEY,
} from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { z } from 'zod';
import type { ArtifactToolDeps, ArtifactToolRun, LiveAuthor } from './run';
import type { ImportScope, WorkspaceAccess } from '../import/types';
import type { CodeExecutionContext } from '~/agents/execution';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import type { CheckAccessParams } from '~/middleware/access';
import type { LiveHandlerDeps } from '../live/handlers';
import type { LiveService } from '../live/service';
import type { ArtifactCaller } from '../service';
import type { ArtifactChannel } from './display';
import type { ServerRequest } from '~/types';
import type { PageExtras } from './schema';
import {
  createArtifactSchema,
  updateArtifactSchema,
  artifactGuideSchema,
  builtArtifactGuideSchema,
  createBuiltArtifactSchema,
  listArtifactsSchema,
  inspectArtifactSchema,
  readArtifactSchema,
  readMarkedArtifactSchema,
  CREATE_ARTIFACT_DESCRIPTION,
  CREATE_BUILT_ARTIFACT_DESCRIPTION,
  UPDATE_ARTIFACT_DESCRIPTION,
  ARTIFACT_GUIDE_DESCRIPTION,
  LIVE_DESCRIPTION,
  BUILT_LIVE_DESCRIPTION,
  UPDATE_LIVE_DESCRIPTION,
  LIVE_GUIDE_DESCRIPTION,
  EMBEDS_DESCRIPTION,
  BUILT_EMBEDS_DESCRIPTION,
  UPDATE_EMBEDS_DESCRIPTION,
  EMBEDS_GUIDE_DESCRIPTION,
  WORKSPACE_DESCRIPTION,
  RECORDS_DESCRIPTION,
  RECORDS_GUIDE_DESCRIPTION,
  withExtras,
  INSPECT_ARTIFACT_DESCRIPTION,
  LIST_ARTIFACTS_DESCRIPTION,
  READ_ARTIFACT_DESCRIPTION,
  READ_MARKUP_DESCRIPTION,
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
import { getRunProject } from '~/agents/host/context';
import { listArtifacts, readArtifact } from './read';
import { toToolParameters } from '~/tools/schema';
import { getMCPAgentTools } from '~/mcp/agent';
import { buildSettingsOf } from '../builder';
import { markupSettingsOf } from '../markup';
import { inspectArtifact } from './inspect';
import { artifactGuide } from './guide';
import { areEmbedsOn } from './embeds';
import { isLiveOn } from './live';

/** Stands for all artifact tools in an agent's `tools`. */
export const ARTIFACT_TOOLS_MARKER: AgentCapabilities.artifact_tools =
  AgentCapabilities.artifact_tools;

type RunOf = (runtime: unknown, input: unknown) => ArtifactToolRun;

interface ArtifactToolSpec {
  /** Whether the model was told that it can copy files of its sandbox. */
  copiesWorkspace?: boolean;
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
  copiesWorkspace?: boolean;
  run: (
    deps: ArtifactToolDeps,
    run: ArtifactToolRun,
    args: z.output<S>,
  ) => string | Promise<string>;
}): ArtifactToolSpec {
  const { name, description, schema, permissions = [], copiesWorkspace, run } = spec;
  return {
    copiesWorkspace,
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

/** The tools that are the same everywhere. */
const OTHERS = [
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

const setOf = (...specs: ArtifactToolSpec[]): ArtifactToolSpecs =>
  new Map(specs.map((spec) => [spec.definition.name, spec]));

const join = (...parts: string[]): string => parts.join('\n\n');

/** What decides about the tools that a model is offered. */
interface Offer extends PageExtras {
  /** React artifacts can be built. */
  build: boolean;
  /** People can draw on artifacts. */
  markup: boolean;
}

function specsOf(offer: Offer): ArtifactToolSpecs {
  const { build, live, embeds, markup, workspace, records } = offer;
  const describe = (
    first: string,
    forLive: string,
    forEmbeds: string,
    forRecords?: string,
  ): string =>
    join(
      first,
      ...(live ? [forLive] : []),
      ...(embeds ? [forEmbeds] : []),
      ...(records && forRecords ? [forRecords] : []),
    );
  const describeWriter = (...parts: Parameters<typeof describe>): string =>
    join(describe(...parts), ...(workspace ? [WORKSPACE_DESCRIPTION] : []));
  return setOf(
    define({
      name: CREATE_ARTIFACT,
      description: build
        ? describeWriter(
            CREATE_BUILT_ARTIFACT_DESCRIPTION,
            BUILT_LIVE_DESCRIPTION,
            BUILT_EMBEDS_DESCRIPTION,
            RECORDS_DESCRIPTION,
          )
        : describeWriter(
            CREATE_ARTIFACT_DESCRIPTION,
            LIVE_DESCRIPTION,
            EMBEDS_DESCRIPTION,
            RECORDS_DESCRIPTION,
          ),
      schema: build
        ? withExtras(createBuiltArtifactSchema, offer)
        : withExtras(createArtifactSchema, offer),
      permissions: [Permissions.CREATE],
      copiesWorkspace: workspace,
      run: createArtifact,
    }),
    define({
      name: UPDATE_ARTIFACT,
      description: describeWriter(
        UPDATE_ARTIFACT_DESCRIPTION,
        UPDATE_LIVE_DESCRIPTION,
        UPDATE_EMBEDS_DESCRIPTION,
      ),
      schema: withExtras(updateArtifactSchema, offer),
      copiesWorkspace: workspace,
      run: updateArtifact,
    }),
    define({
      name: READ_ARTIFACT,
      description: markup
        ? join(READ_ARTIFACT_DESCRIPTION, READ_MARKUP_DESCRIPTION)
        : READ_ARTIFACT_DESCRIPTION,
      schema: markup ? readMarkedArtifactSchema : readArtifactSchema,
      run: readArtifact,
    }),
    ...OTHERS,
    define({
      name: ARTIFACT_GUIDE,
      description: describe(
        ARTIFACT_GUIDE_DESCRIPTION,
        LIVE_GUIDE_DESCRIPTION,
        EMBEDS_GUIDE_DESCRIPTION,
        RECORDS_GUIDE_DESCRIPTION,
      ),
      schema: build ? builtArtifactGuideSchema : artifactGuideSchema,
      run: (_deps, _run, args) => artifactGuide(args, offer),
    }),
  );
}

const EITHER = [true, false];
const keyOf = ({ build, live, embeds, markup, workspace, records }: Offer): string =>
  [build, live, embeds, markup, workspace, records].join();
/** Made once, because a run finds the tool that its model was offered by comparing them. */
const SPECS: ReadonlyMap<string, ArtifactToolSpecs> = new Map(
  EITHER.flatMap((build) =>
    EITHER.flatMap((live) =>
      EITHER.flatMap((embeds) =>
        EITHER.flatMap((markup) =>
          EITHER.flatMap((workspace) =>
            EITHER.map((records): Offer => ({ build, live, embeds, markup, workspace, records })),
          ),
        ),
      ),
    ),
  ).map((offer) => [keyOf(offer), specsOf(offer)]),
);

/** Tools of a server have a name that says so, also those that a run loads on demand. */
const isServerTool = (name: string): boolean => name.includes(Constants.mcp_delimiter);

/** An agent without a tool that a page could call is not told of live data, which saves tokens. */
const specsFor = (
  config: AppConfig | undefined,
  names: readonly string[],
  hasWorkspace: boolean,
): ArtifactToolSpecs =>
  SPECS.get(
    keyOf({
      build: buildSettingsOf(config).enabled,
      live: isLiveOn(config) && names.some(isServerTool),
      embeds: areEmbedsOn(config),
      records: config?.[EXHIBITS_CONFIG_KEY]?.records?.enabled === true,
      markup: markupSettingsOf(config).enabled,
      workspace: hasWorkspace,
    }),
  ) ?? new Map();

/** The tool that the model was offered, also if the setting has changed since. */
const findOffered = (name: string, offered: LCTool | undefined): ArtifactToolSpec | undefined =>
  Array.from(SPECS.values(), (specs) => specs.get(name)).find(
    (spec) => spec !== undefined && spec.definition.description === offered?.description,
  );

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
  permissionType = PermissionTypes.ARTIFACTS,
): Promise<boolean> {
  if (!user) {
    return false;
  }
  try {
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
  hasWorkspace = false,
  config,
  logger,
  ...access
}: RoleAccess & {
  /** Decides about the kinds of artifact that are offered. */
  config?: AppConfig;
  toolRegistry?: LCToolRegistry;
  toolDefinitions?: LCTool[];
  /** The agent works in a sandbox of this deployment, not on somebody's computer. */
  hasWorkspace?: boolean;
  logger: ArtifactToolDeps['logger'];
}): Promise<{ toolDefinitions: LCTool[]; toolNames: string[] }> {
  const taken = new Set(toolDefinitions.map(({ name }) => name));
  /** One read for all tools: the first read of a role may create it, and a second would collide. */
  let role: ReturnType<typeof access.getRoleByName> | undefined;
  const shared: RoleAccess = {
    ...access,
    getRoleByName: (...args) => (role ??= access.getRoleByName(...args)),
  };
  const names = [...taken, ...(toolRegistry?.keys() ?? [])];
  const offered = await Promise.all(
    Array.from(
      specsFor(config, names, hasWorkspace).values(),
      async ({ definition, permissions }) => {
        const isTaken = taken.has(definition.name) || toolRegistry?.has(definition.name) === true;
        return !isTaken && (await isAllowed(shared, permissions, logger)) ? [definition] : [];
      },
    ),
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
export function readRuntime(
  runtime: unknown,
  call: { userId: string; agentId?: string; name: string; input: unknown },
): {
  key?: string;
  origin: { messageId?: string; toolCallId?: string; conversationId?: string };
  signal?: AbortSignal;
} {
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

/** Keeps only what tells the files of the sandbox apart, which the tool node has put on the call. */
function readWorkspace(
  { baseUrl, executionProfile, runtimeSessionHint }: CodeExecutionContext,
  runtime: unknown,
): WorkspaceAccess {
  const toolCall = isRecord(runtime) ? runtime.toolCall : undefined;
  const files = isRecord(toolCall) ? toolCall._injected_files : undefined;
  const oversized = isRecord(toolCall) ? toolCall._oversized_files : undefined;
  return {
    baseUrl,
    executionProfile,
    sessionId: textOf(toolCall, 'session_id'),
    files: Array.isArray(files) ? files : undefined,
    oversized: Array.isArray(oversized) ? oversized : undefined,
    runtimeSessionHint: textOf(toolCall, '_runtime_session_hint') ?? runtimeSessionHint,
  };
}

/** The files and the project that came with the message, for a chat that is not saved yet. */
function readSent(req: ServerRequest): Pick<ImportScope, 'sentFileIds' | 'projectId'> {
  const body: unknown = req.body;
  const files = isRecord(body) && Array.isArray(body.files) ? body.files : [];
  return {
    projectId: getRunProject() ?? textOf(body, 'chatProjectId'),
    sentFileIds: files.flatMap((file: unknown) => textOf(file, 'file_id') ?? []),
  };
}

export interface ArtifactToolLoaderDeps extends ArtifactToolDeps {
  getRoleByName: CheckAccessParams['getRoleByName'];
  /** Whether a capability is in the request's enabled agent capabilities. */
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
  /** Left out where agents may make no live artifacts. */
  live?: Pick<LiveService, 'review'> &
    Pick<LiveHandlerDeps, 'createOAuthCredentialsChanging' | 'createUpstreamTokenProvider'>;
}

/** One tool that a run is about to load. */
export interface ArtifactToolRequest {
  tool: string;
  req?: ServerRequest;
  res?: Response;
  /** The executing agent. */
  agent?: { id?: string; model?: string | null; tools?: readonly unknown[] } | null;
  toolRegistry?: LCToolRegistry;
  channel?: ArtifactChannel;
  /** Where the agent's code runs. */
  codeExecutionContext?: CodeExecutionContext;
  /** The run works on files that several agents share, in a sandbox of its own. */
  sharesRunFiles?: boolean;
  /** Names of all MCP servers that the person has. */
  serverNames?: readonly string[];
  upstreamTokenProvider?: UpstreamTokenProvider;
  /** Set for a run that nobody watches. */
  isUnattended?: boolean;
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
  live: liveDeps,
  ...deps
}: ArtifactToolLoaderDeps): (params: ArtifactToolRequest) => ArtifactToolFactory | null {
  /** Its connections are those of the person's chat. Undefined where a run declares no calls. */
  function authorOf(
    { req, res, agent, toolRegistry, serverNames = [], ...given }: ArtifactToolRequest,
    caller: ArtifactCaller,
  ): LiveAuthor | undefined {
    const person = req?.user;
    if (!liveDeps || !req || !person || !isLiveOn(caller.config)) {
      return undefined;
    }
    const upstreamTokenProvider =
      given.upstreamTokenProvider ??
      (!given.isUnattended ? liveDeps.createUpstreamTokenProvider(req, res, person) : undefined);
    const onOAuthCredentialsChanging = liveDeps.createOAuthCredentialsChanging(req);
    return {
      session: {
        ...caller,
        person,
        connect: {
          upstreamTokenProvider,
          onOAuthCredentialsChanging,
        },
      },
      /**
       * The registry has what this run may use. The keys saved on the agent can be more than that,
       * where a schedule or an API key allows less, so they only count without a registry.
       */
      agent: getMCPAgentTools({
        serverNames,
        ...(toolRegistry ? { registry: toolRegistry } : { tools: agent?.tools }),
      }),
      registry: toolRegistry,
      review: liveDeps.review,
    };
  }

  return (request) => {
    const { tool: name, req, agent, toolRegistry, channel } = request;
    const spec = findOffered(name, toolRegistry?.get(name));
    if (!spec) {
      return null;
    }
    return async () => {
      const { user, config } = req ?? {};
      if (!req || !user?.id || !config || !isArtifactToolsConfigured(config)) {
        return null;
      }
      const code = request.sharesRunFiles ? undefined : request.codeExecutionContext;
      const needsSandbox =
        spec.copiesWorkspace === true && code !== undefined && code.environmentType !== 'attached';
      /** Without the request, so that no earlier answer is reused. */
      const access = { user, getRoleByName };
      const [isEnabled, isPermitted, hasCode, mayRunCode] = await Promise.all([
        checkCapability(req, ARTIFACT_TOOLS_MARKER),
        isAllowed(access, spec.permissions, deps.logger),
        needsSandbox && checkCapability(req, AgentCapabilities.execute_code),
        needsSandbox && isAllowed(access, [Permissions.USE], deps.logger, PermissionTypes.RUN_CODE),
      ]);
      if (!isEnabled || !isPermitted) {
        return null;
      }
      const { id, role = '', tenantId, idOnTheSource = null } = user;
      const caller = { config, user: { id, role, tenantId, idOnTheSource } };
      const live = authorOf(request, caller);
      const sent = readSent(req);
      return spec.create(deps, (runtime, input) => {
        const { key, origin, signal } = readRuntime(runtime, {
          userId: id,
          agentId: agent?.id,
          name,
          input,
        });
        const model = agent?.model ?? undefined;
        const made = { by: 'model' as const, model, agentId: agent?.id, ...origin };
        const author = live && { ...live, origin: made };
        const scope = {
          ...sent,
          conversationId: origin.conversationId,
          workspace: code && hasCode && mayRunCode ? readWorkspace(code, runtime) : undefined,
        };
        return { caller, signal, channel, live: author, scope, call: { key, origin: made } };
      });
    };
  };
}
