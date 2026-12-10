import {
  Constants,
  actionDelimiter,
  actionDomainSeparator,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';
import type { ActionMetadata } from 'librechat-data-provider';
import type { ActionToolLike } from './tools';
import { mergeActionMetadataForUpdate } from './credentials';
import { mergeAgentActionTools } from './tools';

export const ACTION_CREDENTIAL_REFRESH_MESSAGE =
  'Action credentials must be re-entered when changing the domain, OpenAPI server URL, or authentication settings';

/** Map a lost agent revision to a retryable conflict without exposing database errors. */
export function getAgentActionWriteStatus(error: unknown): 409 | 500 {
  return error != null &&
    typeof error === 'object' &&
    'statusCode' in error &&
    error.statusCode === 409
    ? 409
    : 500;
}

type StoredActionForUpdate = {
  metadata?: ActionMetadata | null;
};

export type PlanAgentActionUpdateParams = {
  agentActions: string[];
  agentTools: string[];
  incomingFunctions: ActionToolLike[];
  incomingMetadata: ActionMetadata;
  actionId: string;
  requestedActionId?: string;
  encodedDomain: string;
  legacyDomain?: string;
  previousLegacyDomain?: string;
  storedAction?: StoredActionForUpdate | null;
};

export type PlannedAgentActionUpdate = {
  actionId: string;
  metadata: ActionMetadata;
  actions: string[];
  tools: string[];
  targetChanged: boolean;
  requiresCredentialRefresh: boolean;
  deleteOAuthTokens: boolean;
};

export type ActionOAuthTokenDeleteQuery = {
  type: 'oauth' | 'oauth_refresh';
  identifier: RegExp;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getUpdatedAgentActionRefs({
  agentActions,
  actionId,
  requestedActionId,
  encodedDomain,
}: Pick<
  PlanAgentActionUpdateParams,
  'agentActions' | 'actionId' | 'requestedActionId' | 'encodedDomain'
>): {
  actions: string[];
  previousEncodedDomain?: string;
} {
  const actions: string[] = [];
  let previousEncodedDomain: string | undefined;

  for (const action of agentActions) {
    const [actionDomain, currentActionId] = action.split(actionDelimiter);
    if (
      (requestedActionId && currentActionId === requestedActionId) ||
      currentActionId === actionId
    ) {
      previousEncodedDomain = actionDomain;
      continue;
    }

    actions.push(action);
  }

  actions.push(`${encodedDomain}${actionDelimiter}${actionId}`);

  return {
    actions,
    previousEncodedDomain,
  };
}

export function legacyActionDomainEncode(domain?: string): string {
  if (!domain) {
    return '';
  }

  if (domain.length <= Constants.ENCODED_DOMAIN_LENGTH) {
    return domain.replace(/\./g, actionDomainSeparator);
  }

  const modifiedDomain = Buffer.from(domain).toString('base64');
  return modifiedDomain.substring(0, Constants.ENCODED_DOMAIN_LENGTH);
}

export function buildActionOAuthTokenDeleteQueries(
  actionId: string,
): ActionOAuthTokenDeleteQuery[] {
  const escapedActionId = escapeRegExp(actionId);

  return [
    {
      type: 'oauth',
      identifier: new RegExp(`^[^:]+:${escapedActionId}$`),
    },
    {
      type: 'oauth_refresh',
      identifier: new RegExp(`^[^:]+:${escapedActionId}:refresh$`),
    },
  ];
}

export function planAgentActionUpdate({
  agentActions,
  agentTools,
  incomingFunctions,
  incomingMetadata,
  actionId,
  requestedActionId,
  encodedDomain,
  legacyDomain,
  previousLegacyDomain,
  storedAction,
}: PlanAgentActionUpdateParams): PlannedAgentActionUpdate {
  const metadataUpdate = storedAction
    ? mergeActionMetadataForUpdate({
        storedMetadata: storedAction.metadata ?? {},
        incomingMetadata,
      })
    : {
        metadata: incomingMetadata,
        targetChanged: false,
        requiresCredentialRefresh: false,
      };

  const { actions, previousEncodedDomain } = getUpdatedAgentActionRefs({
    agentActions,
    actionId,
    requestedActionId,
    encodedDomain,
  });

  const tools = mergeAgentActionTools({
    existingTools: agentTools,
    incomingFunctions,
    encodedDomain,
    actionId,
    requestedActionId,
    legacyDomain,
    previousEncodedDomain,
    previousLegacyDomain,
    previousRawSpec: storedAction?.metadata?.raw_spec,
  });

  return {
    actionId,
    actions,
    tools,
    metadata: metadataUpdate.metadata,
    targetChanged: metadataUpdate.targetChanged,
    requiresCredentialRefresh: metadataUpdate.requiresCredentialRefresh,
    deleteOAuthTokens: Boolean(metadataUpdate.targetChanged && requestedActionId),
  };
}

export function planActionSave({
  agentId,
  requestedActionId,
  storedAction,
  agentActions,
  agentTools,
  incomingFunctions,
  incomingMetadata,
  encodedDomain,
  legacyDomain,
  previousLegacyDomain,
  createId,
}: Omit<PlanAgentActionUpdateParams, 'actionId' | 'storedAction'> & {
  agentId: string;
  storedAction?: (StoredActionForUpdate & { agent_id?: string }) | null;
  createId: () => string;
}):
  | { ok: false; error: { code: 'protected_action_header'; message: string } }
  | { ok: true; value: PlannedAgentActionUpdate & { isNew: boolean } } {
  const existing = Boolean(
    requestedActionId &&
      storedAction?.agent_id === agentId &&
      agentActions.some((ref) => ref.endsWith(`${actionDelimiter}${requestedActionId}`)),
  );
  const actionId = existing && requestedActionId ? requestedActionId : createId();
  const planned = planAgentActionUpdate({
    agentActions,
    agentTools,
    incomingFunctions,
    incomingMetadata,
    actionId,
    requestedActionId: existing ? requestedActionId : undefined,
    encodedDomain,
    legacyDomain,
    previousLegacyDomain: existing ? previousLegacyDomain : undefined,
    storedAction: existing ? storedAction : undefined,
  });
  if (
    planned.metadata.raw_spec &&
    !validateAndParseOpenAPISpec(
      planned.metadata.raw_spec,
      planned.metadata.auth?.custom_auth_header,
    ).status
  ) {
    return {
      ok: false,
      error: { code: 'protected_action_header', message: 'Invalid OpenAPI specification' },
    };
  }
  return { ok: true, value: { ...planned, isNew: !existing } };
}

export async function deleteActionAndCredentials(
  actionId: string,
  agentId: string,
  deps: {
    deleteAction: (query: { actionId: string; agentId: string }) => Promise<unknown>;
    deleteTokens: (query: ActionOAuthTokenDeleteQuery) => Promise<unknown>;
  },
): Promise<boolean> {
  await Promise.all(buildActionOAuthTokenDeleteQueries(actionId).map(deps.deleteTokens));
  return Boolean(await deps.deleteAction({ actionId, agentId }));
}

export function removeAgentActionRef(
  refs: string[],
  id: string,
): { actions: string[]; domain: string } {
  const actions: string[] = [];
  let domain = '';
  for (const ref of refs) {
    const [encoded, current] = ref.split(actionDelimiter);
    if (current === id) {
      domain = encoded;
    } else {
      actions.push(ref);
    }
  }
  return { actions, domain };
}
