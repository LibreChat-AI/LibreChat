import {
  Constants,
  isActionTool,
  actionDelimiter,
  actionDomainSeparator,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';
import type { ActionMetadata } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ActionPolicyConfig } from './save';
import type { ActionToolLike } from './tools';
import {
  extractActionIds,
  getSpecOperationNames,
  mergeAgentActionTools,
  parseActionRef,
} from './tools';
import { mergeActionMetadataForUpdate } from './credentials';
import { resolveActionDestination } from './domains';
import { refuseSavedOrigin } from './save';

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

type SiblingActionForUpdate = {
  action_id?: string;
  metadata?: { domain?: string | null; raw_spec?: string | null } | null;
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
  siblingActions?: ReadonlyArray<SiblingActionForUpdate>;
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

function collectPreservedSiblingTools(
  remainingRefs: ReadonlyArray<{ domain: string; actionId: string }>,
  existingTools: readonly string[],
  siblingActions?: ReadonlyArray<SiblingActionForUpdate>,
): Set<string> {
  const preserved = new Set<string>();
  if (!siblingActions?.length || remainingRefs.length === 0) {
    return preserved;
  }
  const byId = new Map<string, SiblingActionForUpdate>();
  for (const action of siblingActions) {
    if (action.action_id) {
      byId.set(action.action_id, action);
    }
  }
  for (const ref of remainingRefs) {
    const sibling = byId.get(ref.actionId);
    const domainKeys = new Set([
      ...getActionDomainKeys(ref.domain),
      ...getActionDomainKeys(sibling?.metadata?.domain),
    ]);
    const ops = getSpecOperationNames(sibling?.metadata?.raw_spec ?? undefined);
    if (ops.length === 0) {
      for (const tool of existingTools) {
        if (tool && toolMatchesDomainKeys(tool, domainKeys)) {
          preserved.add(tool);
        }
      }
      continue;
    }
    for (const op of ops) {
      for (const key of domainKeys) {
        preserved.add(`${op}${actionDelimiter}${key}`);
      }
    }
  }
  return preserved;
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
  siblingActions,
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

  const remainingSiblingRefs = actions
    .map(parseActionRef)
    .filter(
      (ref): ref is { domain: string; actionId: string } =>
        ref != null && ref.actionId !== actionId && ref.actionId !== requestedActionId,
    );
  const preservedTools = collectPreservedSiblingTools(
    remainingSiblingRefs,
    agentTools,
    siblingActions,
  );

  const mergedTools = mergeAgentActionTools({
    existingTools: agentTools,
    incomingFunctions,
    encodedDomain,
    actionId,
    requestedActionId,
    legacyDomain,
    previousEncodedDomain,
    previousLegacyDomain,
    previousRawSpec: storedAction?.metadata?.raw_spec,
    preservedTools,
  });

  /** If this save moved an action off `previousEncodedDomain` and no remaining attached action
   *  covers that domain, drop any stray tools targeting the abandoned domain so moving an action
   *  off a domain cannot uncover a detached action on that domain. */
  const nextAttachedDomains = getAttachedActionDomainKeys(actions);
  const abandonedDomains = new Set<string>();
  if (previousEncodedDomain && previousEncodedDomain !== encodedDomain) {
    for (const key of getActionDomainKeys(previousEncodedDomain)) {
      if (!nextAttachedDomains.has(key)) {
        abandonedDomains.add(key);
      }
    }
  }
  const tools =
    abandonedDomains.size > 0
      ? mergedTools.filter((tool) => !toolMatchesDomainKeys(tool, abandonedDomains))
      : mergedTools;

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
  siblingActions,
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
    siblingActions: existing ? siblingActions : undefined,
  });
  if (
    planned.metadata.raw_spec &&
    !validateAndParseOpenAPISpec(
      planned.metadata.raw_spec,
      planned.metadata.auth?.custom_auth_header,
      true,
    ).status
  ) {
    return {
      ok: false,
      error: { code: 'protected_action_header', message: 'Invalid OpenAPI specification' },
    };
  }
  return { ok: true, value: { ...planned, isNew: !existing } };
}

/** Sends an approved save error at the request boundary before the route writes anything. */
export async function planActionSaveForRequest(
  params: Parameters<typeof planActionSave>[0],
  config: ActionPolicyConfig | undefined,
  res: Response,
  deps?: {
    getActions?: (
      query: { actionId: string[]; agentId: string },
      sensitive: boolean,
    ) => Promise<SiblingActionForUpdate[]>;
  },
): Promise<(PlannedAgentActionUpdate & { isNew: boolean }) | null> {
  let saveParams = params;
  if (
    saveParams.siblingActions === undefined &&
    saveParams.requestedActionId &&
    saveParams.storedAction &&
    deps?.getActions
  ) {
    const siblingIds = extractActionIds(saveParams.agentActions).filter(
      (id) => id !== saveParams.requestedActionId,
    );
    if (siblingIds.length > 0) {
      const siblingActions = await deps.getActions(
        { actionId: siblingIds, agentId: saveParams.agentId },
        true,
      );
      saveParams = { ...saveParams, siblingActions };
    }
  }
  const result = planActionSave(saveParams);
  if (!result.ok) {
    res.status(400).json({ message: result.error.message });
    return null;
  }

  const { domain, raw_spec: rawSpec } = result.value.metadata;
  const target = domain ? resolveActionDestination(domain, rawSpec) : null;
  if (rawSpec && !target) {
    res.status(400).json({ message: 'Invalid OpenAPI spec or mismatched domain' });
    return null;
  }

  const refusal = await refuseSavedOrigin(target?.origin ?? domain, config);
  if (refusal) {
    res.status(400).json(refusal);
    return null;
  }

  return result.value;
}

export async function deleteActionAndCredentials(
  actionId: string,
  agentId: string,
  deps: {
    deleteAction: (query: { actionId: string; agentId: string }) => Promise<unknown>;
    deleteTokens: (query: ActionOAuthTokenDeleteQuery) => Promise<unknown>;
    getActions: (
      query: { actionId: string; agentId: string },
      sensitive: boolean,
    ) => Promise<
      Array<{
        action_id: string;
      }>
    >;
  },
): Promise<boolean> {
  const actions = await deps.getActions({ actionId, agentId }, true);
  if (!actions.some((action) => action.action_id === actionId)) return false;
  await Promise.all(buildActionOAuthTokenDeleteQueries(actionId).map(deps.deleteTokens));
  return Boolean(await deps.deleteAction({ actionId, agentId }));
}

export async function deleteActionForRequest(
  params: {
    agentId: string;
    actionId: string;
    actions: string[];
    tools: string[];
    userId: string;
  },
  deps: {
    updateAgent: (
      query: { id: string },
      data: { tools: string[]; actions: string[] },
      options: { updatingUserId: string; forceVersion: true; preserveMCPAccess: true },
    ) => Promise<unknown>;
    deleteAction: (query: { actionId: string; agentId: string }) => Promise<unknown>;
    deleteTokens: (query: ActionOAuthTokenDeleteQuery) => Promise<unknown>;
    getActions: (
      query: { actionId: string | string[]; agentId: string },
      sensitive: boolean,
    ) => Promise<
      Array<{
        action_id: string;
        metadata?: { domain?: string | null; raw_spec?: string | null };
      }>
    >;
  },
): Promise<'deleted' | 'missing'> {
  const { agentId, actionId, actions, tools, userId } = params;
  const { actions: updated, domain } = removeAgentActionRef(actions, actionId);
  if (domain) {
    const remainingRefs = updated
      .map(parseActionRef)
      .filter((ref): ref is { domain: string; actionId: string } => ref != null);
    const queryActionId =
      remainingRefs.length > 0 ? [actionId, ...remainingRefs.map((ref) => ref.actionId)] : actionId;
    const existingActions = await deps.getActions({ actionId: queryActionId, agentId }, true);
    const actionById = new Map(existingActions.map((action) => [action.action_id, action]));
    const targetAction = actionById.get(actionId);
    const targetDomainKeys = new Set([
      ...getActionDomainKeys(domain),
      ...getActionDomainKeys(targetAction?.metadata?.domain),
    ]);
    const sameDomainSiblings = remainingRefs.filter((ref) => {
      const sibling = actionById.get(ref.actionId);
      const siblingKeys = [
        ...getActionDomainKeys(ref.domain),
        ...getActionDomainKeys(sibling?.metadata?.domain),
      ];
      return siblingKeys.some((key) => targetDomainKeys.has(key));
    });
    const matchesActionIdTool = (tool: string): boolean =>
      isActionTool(tool) ? tool.endsWith(`${actionDelimiter}${actionId}`) : tool.includes(actionId);

    let updatedTools: string[];
    if (sameDomainSiblings.length === 0) {
      const legacyDomain = legacyActionDomainEncode(targetAction?.metadata?.domain ?? undefined);
      const targetOps = getSpecOperationNames(targetAction?.metadata?.raw_spec ?? undefined);
      const legacyOpTools = new Set<string>();
      if (legacyDomain && targetOps.length > 0) {
        for (const op of targetOps) {
          legacyOpTools.add(`${op}${actionDelimiter}${legacyDomain}`);
        }
      }
      updatedTools = tools.filter(
        (tool) =>
          Boolean(tool) &&
          !matchesActionIdTool(tool) &&
          !toolMatchesDomainKeys(tool, targetDomainKeys) &&
          !legacyOpTools.has(tool),
      );
    } else {
      const targetOps = new Set(
        getSpecOperationNames(targetAction?.metadata?.raw_spec ?? undefined),
      );
      const siblingOps = new Set<string>();
      let hasOpaqueSibling = false;
      for (const ref of sameDomainSiblings) {
        const sibling = actionById.get(ref.actionId);
        const ops = getSpecOperationNames(sibling?.metadata?.raw_spec ?? undefined);
        if (ops.length === 0) {
          hasOpaqueSibling = true;
          break;
        }
        for (const op of ops) {
          siblingOps.add(op);
        }
      }
      updatedTools = tools.filter((tool) => {
        if (!tool || matchesActionIdTool(tool)) {
          return false;
        }
        if (targetOps.size === 0 || hasOpaqueSibling) {
          return true;
        }
        const matchedOp = matchToolOperationForDomains(tool, targetDomainKeys);
        if (!matchedOp) {
          return true;
        }
        return !targetOps.has(matchedOp) || siblingOps.has(matchedOp);
      });
    }
    await deps.updateAgent(
      { id: agentId },
      { tools: updatedTools, actions: updated },
      { updatingUserId: userId, forceVersion: true, preserveMCPAccess: true },
    );
  }
  const deleted = await deleteActionAndCredentials(actionId, agentId, deps);
  return deleted ? 'deleted' : 'missing';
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

export async function loadAttachedAgentActions<T>(
  agentId: string,
  agentActions: unknown,
  getActions: (
    query: { agentId: string; actionId: string[] },
    includeSensitive?: boolean,
    options?: { primary?: boolean },
  ) => Promise<T[] | null | undefined>,
  options?: { primary?: boolean },
): Promise<T[]> {
  const actionIds = extractActionIds(agentActions);
  if (actionIds.length === 0) {
    return [];
  }
  const result = options
    ? await getActions({ agentId, actionId: actionIds }, true, options)
    : await getActions({ agentId, actionId: actionIds }, true);
  return result ?? [];
}

const PROTOCOL_REGEX = /^https?:\/\//;
const DOMAIN_SEPARATOR_REGEX = new RegExp(actionDomainSeparator, 'g');

/** Encodes a domain the same way `ActionService.domainParser(domain, true)` does. */
export function encodeActionDomainName(domain?: string | null): string {
  if (!domain) {
    return '';
  }
  const stripped = domain.replace(PROTOCOL_REGEX, '');
  const pathIdx = stripped.indexOf('/');
  const hostname = pathIdx === -1 ? stripped : stripped.substring(0, pathIdx);
  if (!hostname) {
    return '';
  }
  if (hostname.length <= Constants.ENCODED_DOMAIN_LENGTH) {
    return hostname.replace(/\./g, actionDomainSeparator);
  }
  return Buffer.from(hostname).toString('base64').substring(0, Constants.ENCODED_DOMAIN_LENGTH);
}

/** All encoded, normalized, and raw domain keys an Action or action ref may match in `agent.tools`. */
export function getActionDomainKeys(domain?: string | null): string[] {
  if (!domain) {
    return [];
  }
  const keys = new Set<string>();
  const addKey = (key: string): void => {
    if (!key) {
      return;
    }
    keys.add(key);
    if (key.includes(actionDomainSeparator)) {
      keys.add(key.replace(DOMAIN_SEPARATOR_REGEX, '_'));
    }
  };
  addKey(encodeActionDomainName(domain));
  addKey(legacyActionDomainEncode(domain));
  addKey(domain);
  return Array.from(keys);
}

function toolMatchesDomainKeys(tool: string, domainKeys: ReadonlySet<string>): boolean {
  if (!isActionTool(tool)) {
    return false;
  }
  for (const domain of domainKeys) {
    const suffix = `${actionDelimiter}${domain}`;
    if (tool.length > suffix.length && tool.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

/** Domain keys covered by currently attached refs in `agent.actions`. */
export function getAttachedActionDomainKeys(agentActions: unknown): Set<string> {
  const keys = new Set<string>();
  if (!Array.isArray(agentActions)) {
    return keys;
  }
  for (const entry of agentActions) {
    const parts = parseActionRef(entry);
    if (!parts) {
      continue;
    }
    for (const key of getActionDomainKeys(parts.domain)) {
      keys.add(key);
    }
  }
  return keys;
}

/** Whether `tool` is an action tool belonging to a domain currently attached in `attachedDomains`. */
export function isActionToolForAttachedDomain(
  tool: string,
  attachedDomains: ReadonlySet<string>,
): boolean {
  return attachedDomains.size > 0 && toolMatchesDomainKeys(tool, attachedDomains);
}

/** Action tools in `agentTools` whose domain is not covered by any ref in `agentActions`. */
export function getUncoveredActionTools(agentTools: unknown, agentActions: unknown): string[] {
  if (!Array.isArray(agentTools)) {
    return [];
  }
  const attachedDomains = getAttachedActionDomainKeys(agentActions);
  return agentTools.filter(
    (tool): tool is string =>
      typeof tool === 'string' &&
      isActionTool(tool) &&
      !toolMatchesDomainKeys(tool, attachedDomains),
  );
}

function matchToolOperationForDomains(
  tool: string,
  domainKeys: ReadonlySet<string>,
): string | null {
  if (!isActionTool(tool)) {
    return null;
  }
  let matchedDomain = '';
  for (const domain of domainKeys) {
    const suffix = `${actionDelimiter}${domain}`;
    if (
      tool.length > suffix.length &&
      tool.endsWith(suffix) &&
      domain.length > matchedDomain.length
    ) {
      matchedDomain = domain;
    }
  }
  if (!matchedDomain) {
    return null;
  }
  return tool.slice(0, tool.length - actionDelimiter.length - matchedDomain.length);
}

function matchesUncoveredLegacyAction(
  action: { metadata?: { domain?: string | null; raw_spec?: string | null } },
  uncoveredTools: readonly string[],
): boolean {
  const domainKeys = new Set(getActionDomainKeys(action.metadata?.domain));
  if (domainKeys.size === 0) {
    return false;
  }
  const specOps = getSpecOperationNames(action.metadata?.raw_spec ?? undefined);
  const specOpSet = specOps.length > 0 ? new Set(specOps) : null;
  for (const tool of uncoveredTools) {
    const op = matchToolOperationForDomains(tool, domainKeys);
    if (op && (specOpSet == null || specOpSet.has(op))) {
      return true;
    }
  }
  return false;
}

/**
 * Loads Action documents for runtime tool definition and execution loading.
 *
 * Actions explicitly listed in `agent.actions` are queried by `action_id` so detached historical
 * actions are excluded even when they share a domain or legacy HTTPS domain prefix with an
 * attached action. For older agents whose `actions` field is missing or lacks a ref while
 * `agent.tools` still names an action tool on an uncovered domain, falls back to matching stored
 * actions for `agent.id` by domain (and operationId when `raw_spec` is present) so those agents
 * keep working. When `agent.actions` is absent and no stored action matches the real domain
 * encoding (for example, custom/mocked domain parsers in `ToolService`), returns the `agentId`
 * query results so downstream tool matching still enforces `agent.tools`.
 */
export async function loadAgentActionSets<
  T extends { action_id?: string; metadata?: { domain?: string | null; raw_spec?: string | null } },
>(
  agent: { id: string; _id?: unknown; actions?: unknown; tools?: unknown } | null | undefined,
  loadActionSets: (query: {
    agentId: string;
    actionId?: string[];
  }) => Promise<T[] | null | undefined>,
): Promise<T[]> {
  if (!agent?.id) {
    return [];
  }
  const actionIds = extractActionIds(agent.actions);
  const attachedDomains = getAttachedActionDomainKeys(agent.actions);
  const rawTools = Array.isArray(agent.tools)
    ? agent.tools.filter((tool): tool is string => typeof tool === 'string' && isActionTool(tool))
    : [];
  const uncoveredTools = rawTools.filter((tool) => !toolMatchesDomainKeys(tool, attachedDomains));
  if (actionIds.length === 0 && uncoveredTools.length === 0) {
    return [];
  }
  if (uncoveredTools.length === 0) {
    return (await loadActionSets({ agentId: agent.id, actionId: actionIds })) ?? [];
  }

  let attachedActions: T[] = [];
  if (actionIds.length > 0) {
    attachedActions = (await loadActionSets({ agentId: agent.id, actionId: actionIds })) ?? [];
    for (const action of attachedActions) {
      for (const key of getActionDomainKeys(action.metadata?.domain)) {
        attachedDomains.add(key);
      }
    }
    const remainingUncovered = uncoveredTools.filter(
      (tool) => !toolMatchesDomainKeys(tool, attachedDomains),
    );
    if (remainingUncovered.length === 0) {
      return attachedActions;
    }
    const allActions = (await loadActionSets({ agentId: agent.id })) ?? [];
    const attachedIdSet = new Set(actionIds);
    return allActions.filter(
      (action) =>
        (action.action_id != null && attachedIdSet.has(action.action_id)) ||
        matchesUncoveredLegacyAction(action, remainingUncovered),
    );
  }

  const allActions = (await loadActionSets({ agentId: agent.id })) ?? [];
  const matched = allActions.filter((action) =>
    matchesUncoveredLegacyAction(action, uncoveredTools),
  );
  if (!Array.isArray(agent.actions) && matched.length === 0) {
    return allActions;
  }
  return matched;
}

function isActionToolName(tool: unknown): tool is string {
  return typeof tool === 'string' && isActionTool(tool);
}

/**
 * Keeps Action documents referenced by their agent's `actions` list, plus legacy actions whose
 * domain (and operationId when `raw_spec` is present) matches an uncovered action tool in
 * `agent.tools` so older agents stay editable.
 */
export function filterAttachedActions<
  T extends {
    agent_id?: string;
    action_id?: string;
    metadata?: { domain?: string | null; raw_spec?: string | null };
  },
>(
  agents: ReadonlyArray<{ id: string; actions?: unknown; tools?: unknown }>,
  actions: readonly T[],
): T[] {
  const byAgent = new Map<
    string,
    { ids: Set<string>; domains: Set<string>; actionTools: string[] }
  >();
  for (const agent of agents) {
    byAgent.set(agent.id, {
      ids: new Set(extractActionIds(agent.actions)),
      domains: getAttachedActionDomainKeys(agent.actions),
      actionTools: Array.isArray(agent.tools) ? agent.tools.filter(isActionToolName) : [],
    });
  }
  /** Enrich each agent's covered domains with the live `metadata.domain` of its attached actions
   *  so legacy-encoded tools (`aHR0cHM6Ly`) of an attached HTTPS action never trigger fallback
   *  matching against unrelated detached HTTPS actions. */
  for (const action of actions) {
    if (!action.agent_id || !action.action_id) {
      continue;
    }
    const entry = byAgent.get(action.agent_id);
    if (entry?.ids.has(action.action_id)) {
      for (const key of getActionDomainKeys(action.metadata?.domain)) {
        entry.domains.add(key);
      }
    }
  }
  const uncoveredByAgent = new Map<string, string[]>();
  for (const [agentId, entry] of byAgent.entries()) {
    uncoveredByAgent.set(
      agentId,
      entry.actionTools.filter((tool) => !toolMatchesDomainKeys(tool, entry.domains)),
    );
  }
  return actions.filter((action) => {
    if (!action.agent_id || !action.action_id) {
      return false;
    }
    const entry = byAgent.get(action.agent_id);
    if (!entry) {
      return false;
    }
    if (entry.ids.has(action.action_id)) {
      return true;
    }
    const uncoveredTools = uncoveredByAgent.get(action.agent_id) ?? [];
    return uncoveredTools.length > 0 && matchesUncoveredLegacyAction(action, uncoveredTools);
  });
}

/** Loads all currently attached Action documents across agents editable by the caller. */
export async function listEditableAttachedActions<
  T extends {
    agent_id?: string;
    action_id?: string;
    metadata?: { domain?: string | null; raw_spec?: string | null };
  },
>(
  editableAgentObjectIds: unknown[],
  deps: {
    getListAgentsByAccess: (params: {
      accessibleIds: unknown[];
      limit: null;
      includeActions: true;
    }) => Promise<{ data: Array<{ id: string; actions?: unknown; tools?: unknown }> }>;
    getActions: (query: { agentId: string[] }) => Promise<T[]>;
  },
): Promise<T[]> {
  const agentsResponse = await deps.getListAgentsByAccess({
    accessibleIds: editableAgentObjectIds,
    limit: null,
    includeActions: true,
  });
  const hasAttachments = agentsResponse.data.some(
    ({ actions, tools }) =>
      (Array.isArray(actions) && actions.some((ref) => parseActionRef(ref) != null)) ||
      (Array.isArray(tools) && tools.some(isActionToolName)),
  );
  if (!hasAttachments) {
    return [];
  }
  const editableAgentIds = agentsResponse.data.map((agent) => agent.id);
  const storedActions = await deps.getActions({ agentId: editableAgentIds });
  return filterAttachedActions(agentsResponse.data, storedActions);
}
