import {
  Constants,
  resolveModelSpecEndpoint,
  ResourceType,
  PermissionBits,
  Permissions,
  PermissionTypes,
  isAgentsEndpoint,
  isRetiredEndpoint,
  resolveModelCatalogKey,
  playgroundChange,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import type {
  TEndpointsConfig,
  TModelsConfig,
  MessageFilterPiiConfig,
  EModelEndpoint,
  PluginNote,
  PlaygroundAuthor,
  PlaygroundChange,
  PlaygroundResult,
  PlaygroundState,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import type { ForcedRetentionStore } from '../conversations/retention';
import type { SubmissionAdmission } from '../agents/hooks/submission';
import type { CheckAccessParams } from '../middleware/access';
import type { LeaseDeps } from '../admin/lease';
import {
  ResourcePermissionsBusyError,
  ResourcePermissionsUnavailableError,
} from '../acl/accessControlService';
import {
  assertChatMutationAllowed,
  assertStoredMessageMutationAllowed,
} from '../protection/messageMutations';
import { isContentFilterError, messageFilterErrorBody } from '../middleware/contentFilter';
import { applyForcedRetention } from '../conversations/retention';
import { admitSubmission } from '../agents/hooks/submission';
import { getSafeErrorMetadata } from '../utils/errors';
import { findModelSpecByName } from '../modelSpecs';
import { withConversationHistory } from './remove';
import { resolveSender } from '../agents/sender';
import { countTokens } from '../utils/tokenizer';

type Scope = { user: string; conversationId: string };
type Request = {
  params: { conversationId: string };
  user: { id: string; role?: string; tenantId?: string };
  config?: Pick<AppConfig, 'interfaceConfig' | 'filters' | 'messageFilter' | 'modelSpecs'>;
  body?: unknown;
};

type Dependencies = {
  getLegacyPii?: (req: Request) => MessageFilterPiiConfig | undefined;
  retentionStore: ForcedRetentionStore;
  lease: LeaseDeps;
  resolveAuthor: (
    req: Request,
    selection: NonNullable<Extract<PlaygroundChange, { action: 'insert' }>['selection']>,
  ) => Promise<PlaygroundAuthor | null>;
  getPlayground: (scope: Scope) => Promise<PlaygroundState | null>;
  changePlayground: (
    scope: Scope,
    change: PlaygroundChange & { pluginContext?: PluginNote[] },
    tokenCount: number,
    fence: () => Promise<void>,
    retain?: (proposed: Date) => Promise<Date | undefined>,
    author?: PlaygroundAuthor,
    config?: AppConfig['interfaceConfig'],
  ) => Promise<PlaygroundResult>;
  jobs: {
    getCleanupBlockingJobIdsForConversations: (
      user: string,
      ids: string[],
      tenant?: string,
    ) => Promise<string[]>;
  };
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
};

export function requirePlayground(req: Request, res: Response, next: NextFunction): void {
  if (req.config?.interfaceConfig?.playground === true) next();
  else res.sendStatus(404);
}

export function playgroundHandler(
  write: boolean,
  deps: Dependencies,
): (req: Request, res: Response) => Promise<Response> {
  return async (req, res) => {
    if (req.config?.interfaceConfig?.playground !== true) return res.sendStatus(404);
    const scope = { user: req.user.id, conversationId: req.params.conversationId };
    try {
      const active = () =>
        deps.jobs.getCleanupBlockingJobIdsForConversations(
          scope.user,
          [scope.conversationId],
          req.user.tenantId,
        );
      if (!write) {
        const [state, jobs] = await Promise.all([deps.getPlayground(scope), active()]);
        if (!state) return res.sendStatus(404);
        return res.json(
          jobs.length && !state.reason ? { ...state, reason: 'conversation_busy' } : state,
        );
      }
      const parsed = playgroundChange.safeParse(req.body);
      if (!parsed.success) return res.sendStatus(400);
      const { sendUnchecked, ...change } = parsed.data;
      const legacyPii = deps.getLegacyPii?.(req);
      const { text, role } = change;
      assertStoredMessageMutationAllowed(req.config.filters, { text, role }, legacyPii);
      assertChatMutationAllowed(req.config.filters, { text }, legacyPii);
      const selection = change.role === 'assistant' ? change.selection : undefined;
      const author = selection ? await deps.resolveAuthor(req, selection) : undefined;
      if (author === null) return res.sendStatus(403);
      const admission: SubmissionAdmission =
        change.role === 'user'
          ? await admitSubmission(
              {
                sendUnchecked,
                canAsk: true,
                text: change.text,
                quotes: undefined,
                userId: scope.user,
                sessionId: scope.conversationId,
              },
              req.config,
            )
          : { ok: true };
      if (!admission.ok) return res.status(admission.status).json(admission.body);
      const notes = admission.pluginContext?.length ? admission.pluginContext : undefined;
      const noted = notes ? { ...change, pluginContext: notes } : change;
      const tokenCount = await countTokens(change.text);
      const result = await withConversationHistory(
        deps.lease,
        req.user,
        scope.conversationId,
        async (fence) => {
          if ((await active()).length) return { code: 'conversation_busy' };
          const config = req.config?.interfaceConfig;
          const retain = isForcedTemporaryRetention(config?.retentionMode)
            ? (proposed: Date) =>
                applyForcedRetention(deps.retentionStore, {
                  ctx: { userId: scope.user, interfaceConfig: config },
                  conversationId: scope.conversationId,
                  messageId: change.parentMessageId,
                  proposed,
                })
            : undefined;
          return deps.changePlayground(scope, noted, tokenCount, fence, retain, author, config);
        },
      );
      if (!result) return res.sendStatus(404);
      if ('code' in result) return res.status(409).json(result);
      return res.json(result);
    } catch (error) {
      if (isContentFilterError(error))
        return res.status(error.statusCode).json(messageFilterErrorBody(error));
      if (error instanceof ResourcePermissionsBusyError)
        return res.status(409).json({ code: 'conversation_busy' });
      if (error instanceof ResourcePermissionsUnavailableError) return res.sendStatus(503);
      deps.logger.error('Playground request failed', getSafeErrorMetadata(error));
      return res.sendStatus(500);
    }
  };
}

type Selection = Parameters<Dependencies['resolveAuthor']>[1];

export function createPlaygroundAuthor(deps: {
  getRoleByName: CheckAccessParams['getRoleByName'];
  checkAccess: (
    input: Pick<CheckAccessParams, 'getRoleByName' | 'permissions' | 'permissionType'> & {
      user: Request['user'];
    },
  ) => Promise<boolean>;
  getEndpointsConfig: (req: Request) => Promise<TEndpointsConfig>;
  getModelsConfig: (req: Request) => Promise<TModelsConfig>;
  getAgentWithVersionCount: (filter: {
    id: string;
  }) => Promise<{ _id: string; name: string; avatar?: { filepath?: string } | null } | null>;
  checkPermission: (input: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceId: string;
    requiredPermission: number;
  }) => Promise<boolean>;
}): Dependencies['resolveAuthor'] {
  return async (req, { endpoint, model, spec }: Selection) => {
    const endpoints = await deps.getEndpointsConfig(req);
    const config = endpoints?.[endpoint];
    if (
      !Object.prototype.hasOwnProperty.call(endpoints ?? {}, endpoint) ||
      !config ||
      isRetiredEndpoint(endpoint) ||
      isRetiredEndpoint(config.type)
    )
      return null;
    const specs = req.config?.modelSpecs;
    const preset = findModelSpecByName(specs, spec);
    if (
      ((spec || specs?.enforce) && !preset) ||
      (preset && resolveModelSpecEndpoint(preset) !== endpoint)
    )
      return null;
    const agentSelection = isAgentsEndpoint(endpoint);
    const configuredModel = agentSelection ? preset?.preset?.agent_id : preset?.preset?.model;
    if (configuredModel && configuredModel !== model) return null;
    if (agentSelection) {
      if (
        !(await deps.checkAccess({
          user: req.user,
          getRoleByName: deps.getRoleByName,
          permissionType: PermissionTypes.AGENTS,
          permissions: [Permissions.USE],
        }))
      )
        return null;
      const agent = await deps.getAgentWithVersionCount({ id: model });
      if (
        !agent ||
        !(await deps.checkPermission({
          userId: req.user.id,
          role: req.user.role,
          resourceType: ResourceType.AGENT,
          resourceId: agent._id,
          requiredPermission: PermissionBits.VIEW,
        }))
      )
        return null;
      return { endpoint, model, sender: agent.name, iconURL: agent.avatar?.filepath };
    }
    if (!config.userProvide) {
      const models = await deps.getModelsConfig(req);
      const catalog = models?.[resolveModelCatalogKey(endpoint, models)];
      if (!Array.isArray(catalog) || !catalog.includes(model)) return null;
    }
    const option = {
      endpoint: endpoint as EModelEndpoint,
      endpointType: config.type,
      model,
      modelLabel: preset?.preset?.modelLabel,
      modelDisplayLabel: config.modelDisplayLabel,
    };
    const sender = resolveSender({
      agent: { id: String(Constants.EPHEMERAL_AGENT_ID) },
      specLabel: preset?.label,
      endpointOption: option,
    });
    return { endpoint, model, sender, iconURL: preset?.iconURL ?? config.iconURL };
  };
}
