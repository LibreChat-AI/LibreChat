import { logger } from '@librechat/data-schemas';
import { Permissions } from 'librechat-data-provider';
import { tool } from '@librechat/agents/langchain/tools';
import type {
  Agent,
  PermissionTypes,
  TAutomationLimits,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { StructuredToolInterface } from '@librechat/agents/langchain/tools';
import type { LCTool, LCToolRegistry } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { z } from 'zod';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { CheckAccessParams } from '~/middleware/access';
import type { RunRequest } from '~/agents/authority/pause';
import type { GetAppConfigOptions } from '~/app/service';
import type { AutomationToolFamily } from './approval';
import type { ServerRequest } from '~/types';
import type { AutomationCall } from './call';
import { checkAccessWithRequestCache } from '~/middleware/access';
import { startedUnasked } from '~/agents/authority/pause';
import { readRuntime } from '~/exhibit/tools/register';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getRunSecrets } from '~/agents/host/context';
import { isDelegatedKeyRun } from '~/apiKeys/grants';
import { toToolParameters } from '~/tools/schema';
import { automationApproval } from './approval';
import { readRunFacts } from './run';

/** Why a tool did not do what it was asked, as a code and a sentence for the person. */
export interface Refused {
  error: { code: string; message: string };
}
export type Reply = Refused | Record<string, unknown>;

export const refuse = (code: string, message: string): Refused => ({ error: { code, message } });

type RunUser = NonNullable<ServerRequest['user']>;
type AutomationRequest = RunRequest & Pick<ApiKeyAuthRequest, 'apiKeyId' | 'apiKeyBound'>;

/** The run a tool is called in, which may go on in another process. */
export interface ToolRun<L> extends Omit<AutomationCall, 'tool' | 'args' | 'limits'> {
  user: RunUser;
  app: ServerRequest['app'];
  /** The operator's limits and the agent's own, combined. */
  limits: L;
  signal?: AbortSignal;
  preview?: boolean;
}

type Execute = (input: Record<string, unknown>, runtime: unknown) => Promise<Reply>;

interface ToolSpec<D, L> {
  definition: LCTool;
  permissions: Permissions[];
  run: (deps: D, run: ToolRun<L>, args: unknown) => Promise<Reply>;
  create: (execute: Execute) => StructuredToolInterface;
}

/** One tool, as its feature writes it. */
interface ToolDraft<D, L, S extends z.ZodObject> {
  name: string;
  schema: S;
  /** Excludes fields supplied by the approval hook from the model's arguments. */
  publicSchema?: z.ZodObject;
  permissions: Permissions[];
  run: (deps: D, run: ToolRun<L>, args: z.output<S>) => Promise<Reply>;
}

/** Keeps the schema, the arguments of `run` and the definition the model sees in step. */
export function defineTool<D, L, S extends z.ZodObject>(
  family: AutomationToolFamily,
  { name, schema, publicSchema, permissions, run }: ToolDraft<D, L, S>,
): ToolSpec<D, L> {
  const description = family.descriptions[name];
  return {
    permissions,
    definition: {
      name,
      description,
      parameters: toToolParameters(publicSchema ?? schema) as LCTool['parameters'],
      /** A call from code would pass by the question the person is asked. */
      allowed_callers: ['direct'],
    },
    run: (deps, context, args) => run(deps, context, schema.parse(args)),
    create: (execute) =>
      tool(
        async (input: z.output<S>, runtime) => {
          try {
            return JSON.stringify(await execute(input, runtime));
          } catch (error) {
            logger.error(`[automations] ${name} failed`, getSafeErrorMetadata(error));
            return JSON.stringify(refuse('unavailable', 'Something went wrong. Try again later.'));
          }
        },
        { name, description, schema },
      ),
  };
}

export const READ: Permissions[] = [Permissions.USE];
export const WRITE: Permissions[] = [Permissions.USE, Permissions.CREATE];

type RoleAccess = Pick<CheckAccessParams, 'getRoleByName'> & {
  req?: object;
  user?: CheckAccessParams['user'] | null;
};

export interface AutomationToolLoaderDeps<D> {
  /** Called when a tool is about to run, so that a chat without one loads none of its services. */
  getDeps: () => D;
  getRoleByName: CheckAccessParams['getRoleByName'];
  /** Whether a capability is in the request's enabled agent capabilities. */
  checkCapability: (req: ServerRequest, capability: AgentCapabilities) => Promise<boolean>;
}

/** One tool that a run is about to load. */
export interface AutomationToolRequest {
  tool: string;
  req?: ServerRequest;
  /** The executing agent. */
  agent?: Pick<Partial<Agent>, 'id' | 'tool_options'> | null;
  toolRegistry?: LCToolRegistry;
}

export type AutomationToolFactory = () => Promise<StructuredToolInterface | null>;

export interface AutomationToolRegistration {
  toolDefinitions: LCTool[];
  toolNames: string[];
}

export interface AutomationCallerDeps<D> {
  getDeps: () => D;
  getRoleByName: CheckAccessParams['getRoleByName'];
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  app: ServerRequest['app'];
}

/** Executes the call of a run for this person. Null for a tool of another capability. */
export type AutomationCaller = (user: RunUser, call: AutomationCall) => Promise<Reply | null>;

/** How the tools of one capability are offered to runs and loaded in them. */
export interface AutomationTools<D> {
  /**
   * Expands the marker into the tools this run may use. A name that is already taken stays with
   * its owner; `toolNames` lists what was added, so that options set on the marker apply to
   * these tools and to no other of the same name.
   */
  register: (
    params: Omit<RoleAccess, 'req'> & {
      req?: AutomationRequest;
      config?: AppConfig;
      toolRegistry?: LCToolRegistry;
      toolDefinitions?: LCTool[];
    },
  ) => Promise<AutomationToolRegistration>;
  /**
   * The tool loader's dispatch. It answers null for a name whose definition in the run's
   * registry is not ours. Everything that decided about offering the tool is checked again when
   * it is about to run, because settings and roles can change during a run.
   */
  createResolver: (
    deps: AutomationToolLoaderDeps<D>,
  ) => (request: AutomationToolRequest) => AutomationToolFactory | null;
  /**
   * The web process's side of a run that was handed over. Whether the operator offers these tools,
   * their limits and the person's role are read here, so that the run can only ask for less.
   */
  createCaller: (deps: AutomationCallerDeps<D>) => AutomationCaller;
}

interface AutomationToolsInput<D, L> {
  family: AutomationToolFamily;
  /** Separate broker operation so an older web process can never execute a preview. */
  preview?: {
    name: string;
    /** A role lookup that never creates a missing role. */
    role: (deps: D) => CheckAccessParams['getRoleByName'];
  };
  permissionType: PermissionTypes;
  /** The tool that says what there is, and why the run may create nothing. */
  list: string;
  tools: ReadonlyArray<ToolSpec<D, L>>;
  limits: (config: AppConfig | undefined, agent: TAutomationLimits | undefined) => L;
  /** Why a run may create nothing whatever the operator allows, if there is a reason. */
  stops?: (req: RunRequest) => Refused['error'] | undefined;
  /** What the person is told where a run may create nothing. */
  words: Record<'unattended' | 'delegated' | 'blocked' | 'role' | 'nobody', string>;
}

/** The tools behind one automation capability: who gets which, and under what limits. */
export function createAutomationTools<D, L extends TAutomationLimits>({
  family,
  preview,
  permissionType,
  list,
  tools,
  limits,
  stops,
  words,
}: AutomationToolsInput<D, L>): AutomationTools<D> {
  const { capability, asks: create, writes, isOwn } = family;
  const specs = new Map(tools.map((spec) => [spec.definition.name, spec]));

  const mayWriteUnasked = (config: AppConfig | undefined): boolean =>
    config?.endpoints?.agents?.[capability]?.unattended === true;

  /** Why a run may create nothing, or undefined where only a missing card can stop it. */
  function findObstacle(
    config: AppConfig | undefined,
    req: AutomationRequest | undefined,
  ): Refused['error'] | undefined {
    const stopped = req && stops?.(req);
    if (stopped) return stopped;
    /** A key limited to its grants sets up nothing that runs for its owner later on. */
    if (req && isDelegatedKeyRun(req, config)) {
      return refuse('delegated_api_key', words.delegated).error;
    }
    const approval = automationApproval(config?.endpoints?.agents?.toolApproval, create);
    if (startedUnasked(req) && (!mayWriteUnasked(config) || approval !== 'allow')) {
      return refuse('unattended_run', words.unattended).error;
    }
    return approval === 'blocked' ? refuse('approval_off', words.blocked).error : undefined;
  }

  /** Whether this request's run may be offered a tool, apart from the person's role. */
  function mayOffer(
    name: string,
    config: AppConfig | undefined,
    req: AutomationRequest | undefined,
  ): boolean {
    if (name === create) return findObstacle(config, req) == null;
    return !writes.includes(name) || !startedUnasked(req) || mayWriteUnasked(config);
  }

  /** A check that fails to run offers nothing. */
  async function isAllowed(access: RoleAccess, permissions: Permissions[]): Promise<boolean> {
    const { req, user, getRoleByName } = access;
    if (!user) return false;
    try {
      return await checkAccessWithRequestCache({
        req,
        user,
        permissionType,
        permissions,
        getRoleByName,
      });
    } catch (error) {
      logger.error('[automations] Role permission check failed', getSafeErrorMetadata(error));
      return false;
    }
  }

  /** Why the tool that creates is not among this run's tools. */
  function explain(
    config: AppConfig | undefined,
    req: ServerRequest,
    canWrite: boolean,
  ): Refused['error'] {
    if (!canWrite) return refuse('not_permitted', words.role).error;
    return findObstacle(config, req) ?? refuse('nobody_to_ask', words.nobody).error;
  }

  return {
    async register({ toolRegistry, toolDefinitions = [], config, req, ...access }) {
      const taken = new Set(toolDefinitions.map(({ name }) => name));
      const added: LCTool[] = [];
      for (const [name, { definition, permissions }] of specs) {
        if (taken.has(name) || toolRegistry?.has(name) === true) continue;
        if (!mayOffer(name, config, req)) continue;
        /** One after another: the first read of a role may create it, and a second would collide. */
        if (!(await isAllowed({ ...access, req }, permissions))) continue;
        toolRegistry?.set(name, definition);
        added.push(definition);
      }
      return {
        toolDefinitions: [...toolDefinitions, ...added],
        toolNames: added.map(({ name }) => name),
      };
    },

    createResolver:
      ({ getRoleByName, checkCapability, getDeps }) =>
      ({ tool: name, req, agent, toolRegistry }) => {
        const spec = specs.get(name);
        if (!spec || !isOwn(toolRegistry?.get(name))) return null;
        return async () => {
          const { user, config } = req ?? {};
          const agentId = agent?.id;
          if (!req || !user?.id || !agentId || !mayOffer(name, config, req)) return null;
          const [isEnabled, isPermitted, canWrite] = await Promise.all([
            checkCapability(req, capability),
            /** Without the request, so that no earlier answer is reused. */
            isAllowed({ user, getRoleByName }, spec.permissions),
            name === list ? isAllowed({ req, user, getRoleByName }, WRITE) : true,
          ]);
          if (!isEnabled || !isPermitted) return null;
          const userId = user.id;
          const run = {
            ...readRunFacts(req),
            agentId,
            limits: limits(config, agent.tool_options?.[capability]?.limits),
            noCreate: isOwn(toolRegistry?.get(create)) ? undefined : explain(config, req, canWrite),
          };
          return spec.create(async (args, runtime) => {
            const context = { userId, agentId, name, input: args };
            const { key, origin, signal } = readRuntime(runtime, context);
            const { conversationId, toolCallId } = origin;
            const call = { ...run, key, toolCallId, conversationId };
            /** What these tools need of the person's sign-ins stays in the web process. */
            const secrets = getRunSecrets();
            if (secrets) return secrets.automate({ ...call, tool: name, args }, signal);
            return spec.run(getDeps(), { ...call, user, signal, app: req.app }, args);
          });
        };
      },

    createCaller:
      ({ getDeps, getRoleByName, getAppConfig, app }) =>
      async (user, { tool: name, args, ...run }) => {
        const checking = preview != null && name === preview.name;
        const spec = specs.get(checking ? create : name);
        if (!spec) return null;
        const { id: userId, role, tenantId, idOnTheSource } = user;
        const deps = getDeps();
        const roleLookup = checking ? preview.role(deps) : getRoleByName;
        const [isPermitted, config] = await Promise.all([
          isAllowed({ user, getRoleByName: roleLookup }, spec.permissions),
          getAppConfig({ userId, role, tenantId, idOnTheSource }),
        ]);
        if (!config.endpoints?.agents?.capabilities?.includes(capability)) {
          return refuse('unavailable', 'This tool is turned off on this server.');
        }
        if (!isPermitted) return refuse('not_permitted', words.role);
        return spec.run(
          deps,
          { ...run, preview: checking, user, app, limits: limits(config, run.limits) },
          args,
        );
      },
  };
}
