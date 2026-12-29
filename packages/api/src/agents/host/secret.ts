import { z } from 'zod';
import { logger, projectFileRefs } from '@librechat/data-schemas';
import { ErrorTypes, hasActivePiiFields, hasPermissions } from 'librechat-data-provider';
import { isCommandSecretsRequestId, isSealedCommandSecrets } from '@librechat/code/secrets';
import type { AllMethods, AppConfig, IUser } from '@librechat/data-schemas';
import type { SealedCommandSecrets } from '@librechat/code/secrets';
import type { Router } from 'express';
import type { AgentAccessRecord, AgentAccessUser, AuthorizeAgentDeps } from '../access';
import type { ActionToken, ActionTokenReader } from '~/actions/tokens';
import type { GetRemoteAgentPermissionsDeps } from '~/apiKeys/service';
import type { CommandSecretName, SealAnswer } from '../secrets/types';
import type { Admitted, RunAnswers, RunAsker } from './question';
import type { WorkerStatusReader } from '~/code/capabilities';
import type { AgentSecretReader } from '../credentials/store';
import type { TextPurpose } from '~/protection/private/keys';
import type { ServerKeyReader } from '../credentials/server';
import type { CodeBridgeWorkerStatus } from '~/code/bridge';
import type { ParsedServerConfig } from '~/mcp/types';
import type { ToolValueReader } from '~/tools/value';
import type { createRunGrantReader } from './grant';
import type { Lent, RunSecrets } from './context';
import type { TextKeys } from './keys';
import { AgentCredentialError, agentCredentialErrorCodes } from '../credentials/errors';
import { listCommandSecrets, sealAgentSecrets } from '../secrets/command';
import { RunQuestionError, RunRefusal, runQuestion } from './question';
import { agentSecretValuesSchema } from '../credentials/store';
import { digestServerTarget } from '../credentials/server';
import { checkRemoteAgentAccess } from '~/apiKeys/service';
import { decryptActionMetadata } from '~/actions/tokens';
import { textPurposes } from '~/protection/private/keys';
import { getOutboundTimeoutMs } from '~/utils/timeouts';
import { checkProjectAccess } from '~/projects/access';
import { ToolValueNotFoundError } from '~/tools/value';
import { createRunAutomation } from './automation';
import { signCodeApiToken } from '~/auth/codeapi';
import { createRunApprovals } from './approvals';
import { createRunBinding } from './binding';
import { createRunServers } from './servers';
import { signRagToken } from '~/crypto/jwt';
import { createRunAnswer } from './answer';
import { authorizeAgent } from '../access';
import { getRunProject } from './context';
import { createRunFind } from './find';
import { createRunOwn } from './own';

/** Where the web process opens or signs what one run is about to use. */
export const RUN_SECRET_PATH = '/api/agents/host/secret';

/** How `getUserKey` says that a person has no key. The client shows its own text for it. */
const NO_USER_KEY = JSON.stringify({ type: ErrorTypes.NO_USER_KEY });
/** A search token is valid for five minutes, and a search may wait a while before it is sent. */
const SEARCH_REUSE_MS = 3 * 60 * 1000;

const workerQuestion = {
  workerId: z.string().min(1),
  environmentId: z.string().min(1).optional(),
  baseUrl: z.string(),
  bypassCache: z.boolean().optional(),
};
const actionQuestion = { agentId: z.string().min(1), actionId: z.string().min(1) };
const secretRequest = runQuestion.extend({
  /** It names what is wanted. A sealed value is never part of it. */
  want: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('key'),
      name: z.string().min(1),
      activeOnly: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal('value'),
      field: z.string().min(1),
      plugin: z.string().min(1).optional(),
    }),
    z.object({ kind: z.literal('textKey'), purpose: z.enum(textPurposes) }),
    /** A kind of its own: a web process that only finds keys refuses it, and the run seals as before. */
    z.object({ kind: z.literal('makeTextKey'), purpose: z.enum(textPurposes) }),
    /** A kind of its own: a web process that does not know it refuses the question, where one
     *  that dropped an unknown field of `value` would answer with the person's value. */
    z.object({
      kind: z.literal('agentValues'),
      agentId: z.string().min(1),
      tool: z.string().min(1),
    }),
    z.object({
      kind: z.literal('serverValues'),
      agentId: z.string().min(1),
      server: z.string().min(1),
      target: z.string().min(1),
    }),
    z.object({ kind: z.literal('action'), ...actionQuestion }),
    z.object({ kind: z.literal('actionToken'), ...actionQuestion }),
    z.object({ kind: z.literal('sandbox'), worker: z.string().min(1).optional() }),
    z.object({ kind: z.literal('settings') }),
    z.object({ kind: z.literal('worker'), ...workerQuestion }),
    z.object({ kind: z.literal('commandSecrets'), agentId: z.string().min(1) }),
    z.object({
      kind: z.literal('sealSecrets'),
      agentId: z.string().min(1),
      requestId: z.string().refine(isCommandSecretsRequestId),
      worker: z.object(workerQuestion),
      request: z.object({
        workspaceId: z.string().min(1),
        worktree: z.string().optional(),
        cwd: z.string().optional(),
        detached: z.boolean().optional(),
        command: z.string(),
        environmentAction: z.object({ name: z.string(), fingerprint: z.string() }).optional(),
      }),
    }),
    z.object({
      kind: z.literal('search'),
      /** An agent, or a person who added a file to `project`. */
      entityId: z.string().min(1).optional(),
      project: z.string().min(1).optional(),
    }),
  ]),
});
type Want = z.infer<typeof secretRequest>['want'];

const valueSchema = z.object({ value: z.string().nullable() });
const textKeySchema = z.object({ value: z.base64().length(44).nullable() });
const agentValuesSchema = z.object({ values: agentSecretValuesSchema.nullable() });
const serverValuesSchema = z.union([
  z.object({ values: agentSecretValuesSchema }),
  z.object({ code: z.enum(agentCredentialErrorCodes) }),
]);
/** By name, or by the stored form for the credentials of the settings. */
const credentialsSchema = z.record(z.string(), z.string());
const actionTokenSchema: z.ZodType<ActionToken | null> = z
  .object({ access_token: z.string().min(1), expires_at: z.string().optional() })
  .nullable();
const lentSchema: z.ZodType<Lent> = z.object({ token: z.string(), until: z.number() });
/** Already checked by the web process, which reads it from the bridge. */
const workerSchema = z.object({
  status: z
    .custom<CodeBridgeWorkerStatus>(
      (value) => typeof value === 'object' && value !== null && 'status' in value,
    )
    .nullable(),
});

const secretNamesSchema: z.ZodType<{ names: CommandSecretName[] }> = z.object({
  names: z.array(z.object({ name: z.string(), hosts: z.array(z.string()) })),
});
const sealSchema: z.ZodType<SealAnswer> = z.object({
  sealed: z.custom<SealedCommandSecrets>(isSealedCommandSecrets).nullable(),
  own: z.array(z.string()),
  unavailable: z.array(z.string()),
});

/** The run process's side, for one run: a signature is used again for as long as it may be. */
export function createRunSecrets(ask: RunAsker): RunSecrets {
  const lent = new Map<string, { token: Promise<string>; until: number }>();
  const textKeys = new Map<TextPurpose, Promise<Buffer | undefined>>();
  let settings: Promise<Map<string, string>> | undefined;
  const want = (question: Want, signal?: AbortSignal) =>
    ask(RUN_SECRET_PATH, { want: question }, signal);

  /** One that is still being asked for is shared, and one that failed is asked for again. */
  function lend(question: Want): Promise<string> {
    const id = JSON.stringify(question);
    const known = lent.get(id);
    if (known && known.until > Date.now()) return known.token;
    const asked = want(question).then((answer) => lentSchema.parse(answer));
    const entry = { token: asked.then(({ token }) => token), until: Infinity };
    lent.set(id, entry);
    asked.then(
      ({ until }) => (entry.until = until),
      () => (entry.until = 0),
    );
    return entry.token;
  }

  /** One key serves the whole run. That there is none, or no answer, is asked again. */
  function textKey(
    purpose: TextPurpose,
    kind: 'textKey' | 'makeTextKey',
  ): Promise<Buffer | undefined> {
    const ask = async () => {
      const { value } = textKeySchema.parse(await want({ kind, purpose }));
      return value == null ? undefined : Buffer.from(value, 'base64');
    };
    const known = textKeys.get(purpose);
    const asked = known ? known.then((key) => key ?? ask(), ask) : ask();
    textKeys.set(purpose, asked);
    return asked;
  }

  return {
    textKey: (purpose) => textKey(purpose, 'textKey'),
    makeTextKey: (purpose) =>
      textKey(purpose, 'makeTextKey').catch((error: unknown) => {
        if (error instanceof RunQuestionError && error.code === 'invalid_token_request')
          return undefined;
        throw error;
      }),
    key: async (question) => {
      const { value } = valueSchema.parse(await want({ kind: 'key', ...question }));
      if (value == null) throw new Error(NO_USER_KEY);
      return value;
    },
    value: async (question) => valueSchema.parse(await want({ kind: 'value', ...question })).value,
    agentValues: async (question) =>
      agentValuesSchema.parse(await want({ kind: 'agentValues', ...question })).values,
    serverValues: async (question) =>
      serverValuesSchema.parse(await want({ kind: 'serverValues', ...question })),
    action: async (question) =>
      credentialsSchema.parse(await want({ kind: 'action', ...question })),
    actionToken: async (question, signal) =>
      actionTokenSchema.parse(await want({ kind: 'actionToken', ...question }, signal)) ??
      undefined,
    sandbox: (worker) => lend({ kind: 'sandbox', worker }),
    worker: async (question) =>
      workerSchema.parse(await want({ kind: 'worker', ...question })).status,
    commands: {
      list: async (agentId) =>
        secretNamesSchema.parse(await want({ kind: 'commandSecrets', agentId })).names,
      seal: async (question) => sealSchema.parse(await want({ kind: 'sealSecrets', ...question })),
    },
    search: (entityId) => lend({ kind: 'search', entityId, project: entityId && getRunProject() }),
    servers: createRunServers(ask),
    approvals: createRunApprovals(ask),
    own: createRunOwn(ask),
    binding: createRunBinding(ask),
    answer: createRunAnswer(ask),
    find: createRunFind(ask),
    automate: createRunAutomation(ask),
    settings: () => {
      settings ??= want({ kind: 'settings' })
        .then((answer) => new Map(Object.entries(credentialsSchema.parse(answer))))
        .finally(() => (settings = undefined));
      return settings;
    },
  };
}

export interface RunSecretDependencies {
  db: Pick<
    AllMethods,
    | 'getActions'
    | 'getAgent'
    | 'getChatProjectGrant'
    | 'getUserKey'
    | 'listAgentSecrets'
    | 'findCodingSecrets'
  >;
  readValue: ToolValueReader;
  textKeys: TextKeys;
  readAgentSecret: AgentSecretReader;
  readServerKey: ServerKeyReader;
  /** The MCP servers of a person, by name. */
  resolveServers: (
    userId: string,
    user: IUser,
  ) => Promise<Record<string, ParsedServerConfig | undefined>>;
  hasCapability: AuthorizeAgentDeps<AgentAccessRecord, AgentAccessUser>['hasCapability'];
  getEffectivePermissions: GetRemoteAgentPermissionsDeps['getEffectivePermissions'];
  readActionToken: ActionTokenReader;
  readWorker: WorkerStatusReader;
  readGrant: ReturnType<typeof createRunGrantReader>;
  getConfig: (
    user: IUser,
  ) => Promise<Pick<AppConfig, 'actions' | 'config' | 'endpoints' | 'filters' | 'timeouts'>>;
}

/** The error `getUserKey` throws for a person who has no key says so in its text only. */
const isMissingKey = (error: unknown): boolean =>
  error instanceof Error && error.message === NO_USER_KEY;

/**
 * The web side. What is opened or signed is always the run's user's own, or belongs to an agent
 * that this user may run.
 */
export function addRunSecretCalls(
  router: Router,
  answer: RunAnswers,
  deps: RunSecretDependencies,
): void {
  const { db, hasCapability, getEffectivePermissions } = deps;

  /** An API run needs the agent's remote grant, as the run itself did, and a chat the one to see it. */
  async function mayRun({ run, user }: Admitted, agentId: string): Promise<boolean> {
    const { userId } = run;
    const { role, idOnTheSource } = user;
    if (!run.turn) {
      const getAgent = db.getAgent;
      const query = { userId, role, idOnTheSource, agentId, getAgent, getEffectivePermissions };
      return (await checkRemoteAgentAccess(query)).hasAccess;
    }
    const allowed = await authorizeAgent(
      { user: { ...user, id: userId }, agentId, required: 'VIEW' },
      {
        hasCapability,
        getAgent: async (id) => {
          const agent = await db.getAgent({ id });
          return agent && { _id: String(agent._id) };
        },
        checkPermission: async ({ requiredPermission, ...query }) =>
          hasPermissions(
            await getEffectivePermissions({ ...query, idOnTheSource }),
            requiredPermission,
          ),
      },
    );
    return allowed.ok;
  }

  async function requireAgent(admitted: Admitted, agentId: string): Promise<void> {
    if (await mayRun(admitted, agentId)) return;
    throw new RunRefusal('agent_not_allowed', admitted.run.runId);
  }

  /** Whether `memberId` added a file to a project that this user may open. */
  async function sharesFiles(user: IUser, memberId: string, projectId: string): Promise<boolean> {
    const access = await checkProjectAccess(user, projectId, 'content', db);
    return access.ok && projectFileRefs(access.project).some((file) => file.user === memberId);
  }

  async function readAction(
    admitted: Admitted,
    { agentId, actionId }: { agentId: string; actionId: string },
  ) {
    const [[action]] = await Promise.all([
      db.getActions({ actionId, agentId }, true),
      requireAgent(admitted, agentId),
    ]);
    if (!action) throw new RunRefusal('action_not_found', admitted.run.runId);
    return action;
  }

  /** The code service takes the signed name of a worker as proof that its user may use it. */
  async function requireWorker({ run, user }: Admitted, worker: string): Promise<void> {
    const { endpoints } = await deps.getConfig(user);
    const environments = endpoints?.agents?.statefulCodeSessions?.environments;
    if (environments?.some((own) => (own.workerId ?? own.pairing?.workerId) === worker)) return;
    throw new RunRefusal('worker_not_allowed', run.runId);
  }

  async function give(admitted: Admitted, want: Want): Promise<object | null> {
    const { run, user } = admitted;
    const { userId, runId } = run;
    switch (want.kind) {
      case 'key': {
        const { name, activeOnly } = want;
        try {
          return { value: await db.getUserKey({ userId, name, activeOnly }) };
        } catch (error) {
          if (isMissingKey(error)) return { value: null };
          throw error;
        }
      }
      case 'textKey': {
        const key = await deps.textKeys.find(userId, want.purpose);
        return { value: key?.toString('base64') ?? null };
      }
      case 'makeTextKey': {
        const key = await deps.textKeys.make(userId, want.purpose);
        return { value: key?.toString('base64') ?? null };
      }
      case 'value': {
        const { field, plugin } = want;
        try {
          return { value: await deps.readValue(userId, field, true, plugin) };
        } catch (error) {
          if (error instanceof ToolValueNotFoundError) return { value: null };
          throw error;
        }
      }
      case 'agentValues': {
        const { agentId, tool } = want;
        await requireAgent(admitted, agentId);
        return { values: await deps.readAgentSecret({ agentId, tool }) };
      }
      case 'serverValues': {
        const { agentId, server: serverName, target } = want;
        const [servers] = await Promise.all([
          deps.resolveServers(userId, user),
          requireAgent(admitted, agentId),
        ]);
        const { [serverName]: server } = servers;
        if (!server) throw new RunRefusal('server_not_allowed', runId);
        /** The run may still use the server as it was before an editor saved the key again. */
        if (digestServerTarget(server) !== target) return { code: 'server_changed' };
        try {
          return { values: await deps.readServerKey({ agentId, serverName, server }) };
        } catch (error) {
          if (error instanceof AgentCredentialError) return { code: error.code };
          throw error;
        }
      }
      case 'action': {
        const [{ metadata }, { filters }] = await Promise.all([
          readAction(admitted, want),
          deps.getConfig(user),
        ]);
        const { api_key, oauth_client_id, oauth_client_secret } =
          await decryptActionMetadata(metadata);
        /** The run sends the client's secret nowhere. It reads it only to check it for private data. */
        const isChecked = hasActivePiiFields(filters?.actionMetadata?.pii, ['oauth_client_secret']);
        return {
          ...(api_key && { api_key }),
          ...(oauth_client_id && { oauth_client_id }),
          ...(isChecked && oauth_client_secret && { oauth_client_secret }),
        };
      }
      case 'actionToken': {
        const [{ metadata }, config] = await Promise.all([
          readAction(admitted, want),
          deps.getConfig(user),
        ]);
        logger.info('[agent host] A run asks for a token for an action', {
          runId,
          userId,
          actionId: want.actionId,
        });
        const token = await deps.readActionToken({
          userId,
          metadata,
          actionId: want.actionId,
          limits: {
            allowedAddresses: config.actions?.allowedAddresses,
            allowedDomains: config.actions?.allowedDomains,
            operatorDomains: config.config?.actions?.allowedDomains,
            timeoutMs: getOutboundTimeoutMs(config, 'actionsMs'),
          },
        });
        return token ?? null;
      }
      case 'worker': {
        const { endpoints } = await deps.getConfig(user);
        const environments = endpoints?.agents?.statefulCodeSessions?.environments;
        return { status: await deps.readWorker(want, environments) };
      }
      case 'commandSecrets': {
        await requireAgent(admitted, want.agentId);
        return { names: await listCommandSecrets(db, want.agentId) };
      }
      case 'sealSecrets': {
        const [config] = await Promise.all([
          deps.getConfig(user),
          requireAgent(admitted, want.agentId),
        ]);
        const { readWorker } = deps;
        return sealAgentSecrets({ db, readWorker }, { userId, config }, want);
      }
      case 'settings': {
        const { settings } = await deps.readGrant({ userId, tenantId: run.tenantId, user }, true);
        return Object.fromEntries(settings);
      }
      case 'sandbox':
        if (want.worker) await requireWorker(admitted, want.worker);
        return signCodeApiToken({ user, authStrategy: run.authStrategy }, want.worker);
      case 'search': {
        const { entityId, project } = want;
        const isMember = entityId && project && (await sharesFiles(user, entityId, project));
        if (entityId && !isMember) await requireAgent(admitted, entityId);
        return { token: signRagToken(userId, entityId), until: Date.now() + SEARCH_REUSE_MS };
      }
    }
  }

  router.post(
    '/secret',
    answer(secretRequest, (admitted, { want }) => give(admitted, want)),
  );
}
