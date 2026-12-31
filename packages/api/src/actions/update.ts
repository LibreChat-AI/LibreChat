import {
  Constants,
  isActionTool,
  openapiToFunction,
  actionDelimiter,
  actionDomainSeparator,
  validateAndParseOpenAPISpec,
} from 'librechat-data-provider';
import type { ActionMetadata } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ActionDomainDeps, ActionDomainResolution } from './domains';
import type { ActionPolicyConfig } from './save';
import type { ActionToolLike } from './tools';
import {
  extractActionIds,
  getSpecOperationNames,
  mergeAgentActionTools,
  parseActionRef,
} from './tools';
import { resolveActionDestination, resolveActionDomains } from './domains';
import { mergeActionMetadataForUpdate } from './credentials';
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

type ActionOwnership = {
  actionIds: Set<string>;
  domainKeys: Set<string>;
  /** `null` when the action's OpenAPI spec is missing or unreadable. */
  operations: Set<string> | null;
};

function compileActionOwnership(action: {
  actionId?: string;
  refDomain?: string | null;
  metadata?: { domain?: string | null; raw_spec?: string | null } | null;
}): ActionOwnership {
  const domainKeys = new Set<string>([
    ...getActionDomainKeys(action.refDomain),
    ...getActionDomainKeys(action.metadata?.domain),
  ]);
  const ops = getSpecOperationNames(action.metadata?.raw_spec ?? undefined);
  return {
    actionIds: new Set(action.actionId ? [action.actionId] : []),
    domainKeys,
    operations: ops.length > 0 ? new Set(ops) : null,
  };
}

function matchesActionIdTool(tool: string, actionIds: ReadonlySet<string>): boolean {
  for (const id of actionIds) {
    if (!id) {
      continue;
    }
    if (isActionTool(tool) ? tool.endsWith(`${actionDelimiter}${id}`) : tool.includes(id)) {
      return true;
    }
  }
  return false;
}

/**
 * Whether `owner` can own `tool`: the tool carries `owner`'s action ID, or uses one of `owner`'s
 * domain keys and either `owner` declares the operation or its spec cannot be read.
 */
function canActionOwnTool(tool: string, owner: ActionOwnership): boolean {
  if (!tool) {
    return false;
  }
  if (matchesActionIdTool(tool, owner.actionIds)) {
    return true;
  }
  const op = matchToolOperationForDomains(tool, owner.domainKeys);
  if (!op) {
    return false;
  }
  return owner.operations === null || owner.operations.has(op);
}

function isSharedProtocolKey(key: string): boolean {
  if (Constants.ENCODED_DOMAIN_LENGTH > 10) {
    return false;
  }
  const httpsPrefix = Buffer.from('https://')
    .toString('base64')
    .slice(0, Constants.ENCODED_DOMAIN_LENGTH);
  if (key === httpsPrefix) {
    return true;
  }
  const httpPrefix = Buffer.from('http://')
    .toString('base64')
    .slice(0, Math.min(9, Constants.ENCODED_DOMAIN_LENGTH));
  return key.startsWith(httpPrefix);
}

function toolBelongsToAction(
  tool: string,
  owner: ActionOwnership,
  removeLegacyFallback: boolean,
): boolean {
  if (matchesActionIdTool(tool, owner.actionIds)) {
    return true;
  }
  if (!isActionTool(tool)) {
    return false;
  }
  for (const key of owner.domainKeys) {
    const suffix = `${actionDelimiter}${key}`;
    if (tool.length <= suffix.length || !tool.endsWith(suffix)) {
      continue;
    }
    if (removeLegacyFallback || !isSharedProtocolKey(key)) {
      return true;
    }
    const op = tool.slice(0, tool.length - suffix.length);
    if (owner.operations === null || owner.operations.has(op)) {
      return true;
    }
  }
  return false;
}

function compileRemainingOwners(
  remainingRefs: ReadonlyArray<{ domain: string; actionId: string }>,
  siblingActions: ReadonlyArray<SiblingActionForUpdate>,
): ActionOwnership[] {
  const byId = new Map<string, SiblingActionForUpdate>();
  for (const action of siblingActions) {
    if (action.action_id) {
      byId.set(action.action_id, action);
    }
  }
  return remainingRefs.map((ref) =>
    compileActionOwnership({
      actionId: ref.actionId,
      refDomain: ref.domain,
      metadata: byId.get(ref.actionId)?.metadata,
    }),
  );
}

function filterActionToolsByOwnership(
  existingTools: readonly string[],
  removedOwner: ActionOwnership,
  remainingOwners: ReadonlyArray<ActionOwnership>,
  removeLegacyFallback = false,
): string[] {
  return existingTools.filter((tool) => {
    if (!tool) {
      return false;
    }
    if (!toolBelongsToAction(tool, removedOwner, removeLegacyFallback)) {
      return true;
    }
    return remainingOwners.some((owner) => canActionOwnTool(tool, owner));
  });
}

function appendIncomingActionTools(
  retainedTools: readonly string[],
  incomingFunctions: readonly ActionToolLike[],
  encodedDomain: string,
): string[] {
  const seen = new Set(retainedTools);
  const incomingTools: string[] = [];
  for (const fn of incomingFunctions) {
    const name = fn.function?.name;
    if (typeof name !== 'string' || name.length === 0) {
      continue;
    }
    const tool = `${name}${actionDelimiter}${encodedDomain}`;
    if (!seen.has(tool)) {
      seen.add(tool);
      incomingTools.push(tool);
    }
  }
  return retainedTools.concat(incomingTools);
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
  const remainingOwners =
    siblingActions !== undefined && remainingSiblingRefs.length > 0
      ? compileRemainingOwners(remainingSiblingRefs, siblingActions)
      : [];
  const isUpdate = Boolean(requestedActionId || previousEncodedDomain || storedAction);

  let tools: string[];
  if (isUpdate && (remainingSiblingRefs.length === 0 || siblingActions !== undefined)) {
    const storedOps = getSpecOperationNames(storedAction?.metadata?.raw_spec ?? undefined);
    const incomingOps = incomingFunctions
      .map((fn) => fn.function?.name)
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    const replacedOwner: ActionOwnership = {
      actionIds: new Set([actionId, requestedActionId].filter((id): id is string => Boolean(id))),
      domainKeys: new Set([
        ...getActionDomainKeys(previousEncodedDomain),
        ...getActionDomainKeys(previousLegacyDomain),
        ...getActionDomainKeys(storedAction?.metadata?.domain),
        ...getActionDomainKeys(encodedDomain),
        ...getActionDomainKeys(legacyDomain),
        ...getActionDomainKeys(incomingMetadata.domain),
      ]),
      operations:
        storedOps.length > 0
          ? new Set([
              ...storedOps,
              ...incomingOps,
              ...getSpecOperationNames(incomingMetadata.raw_spec ?? undefined),
            ])
          : null,
    };
    const retainedTools = filterActionToolsByOwnership(agentTools, replacedOwner, remainingOwners);
    tools = appendIncomingActionTools(retainedTools, incomingFunctions, encodedDomain);
  } else {
    const preservedTools = new Set(
      agentTools.filter((tool) => remainingOwners.some((owner) => canActionOwnTool(tool, owner))),
    );
    tools = mergeAgentActionTools({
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
  }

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
    siblingActions,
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
      options?: { primary?: boolean },
    ) => Promise<SiblingActionForUpdate[]>;
  },
): Promise<(PlannedAgentActionUpdate & { isNew: boolean }) | null> {
  let saveParams = params;
  if (saveParams.siblingActions === undefined && deps?.getActions) {
    const existingActionId =
      saveParams.requestedActionId && saveParams.storedAction?.agent_id === saveParams.agentId
        ? saveParams.requestedActionId
        : undefined;
    const siblingIds = extractActionIds(saveParams.agentActions).filter(
      (id) => id !== existingActionId,
    );
    if (siblingIds.length > 0) {
      const siblingActions = await deps.getActions(
        { actionId: siblingIds, agentId: saveParams.agentId },
        true,
        { primary: true },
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
      options?: { primary?: boolean },
    ) => Promise<
      Array<{
        action_id: string;
      }>
    >;
  },
): Promise<boolean> {
  const actions = await deps.getActions({ actionId, agentId }, true, { primary: true });
  if (!actions.some((action) => action.action_id === actionId)) return false;
  await Promise.all(buildActionOAuthTokenDeleteQueries(actionId).map(deps.deleteTokens));
  return Boolean(await deps.deleteAction({ actionId, agentId }));
}

/** `missing` means that neither the agent nor the database knows the Action. */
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
      options?: { primary?: boolean },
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
  const listed = updated.length < actions.length;
  if (domain) {
    const remainingRefs = updated
      .map(parseActionRef)
      .filter((ref): ref is { domain: string; actionId: string } => ref != null);
    const queryActionId =
      remainingRefs.length > 0 ? [actionId, ...remainingRefs.map((ref) => ref.actionId)] : actionId;
    const existingActions = await deps.getActions({ actionId: queryActionId, agentId }, true, {
      primary: true,
    });
    const actionById = new Map(existingActions.map((action) => [action.action_id, action]));
    const targetAction = actionById.get(actionId);
    const targetOwner = compileActionOwnership({
      actionId,
      refDomain: domain,
      metadata: targetAction?.metadata,
    });
    const remainingOwners = compileRemainingOwners(remainingRefs, existingActions);
    // A tool under this Action's legacy key can otherwise reattach an unlisted Action.
    const updatedTools = filterActionToolsByOwnership(tools, targetOwner, remainingOwners, true);
    await deps.updateAgent(
      { id: agentId },
      { tools: updatedTools, actions: updated },
      { updatingUserId: userId, forceVersion: true, preserveMCPAccess: true },
    );
  }
  const deleted = await deleteActionAndCredentials(actionId, agentId, deps);
  return deleted || listed ? 'deleted' : 'missing';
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

const PROTOCOL_REGEX = /^https?:\/\//i;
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
  const addVariants = (value: string): void => {
    addKey(encodeActionDomainName(value));
    addKey(legacyActionDomainEncode(value));
    addKey(value);
  };
  addVariants(domain);
  const lower = domain.toLowerCase();
  if (
    lower !== domain &&
    (domain.includes('.') || PROTOCOL_REGEX.test(domain) || domain.includes(actionDomainSeparator))
  ) {
    addVariants(lower);
  }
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

type ExecutionAction = { action_id?: string; metadata: { domain: string; raw_spec?: string } };

/** Check each stored action before opening its domain. An unreadable set cannot fall through to
 * a different action under a colliding current or legacy name. */
export async function inspectExecutionActions<T extends ExecutionAction>(
  stored: T[],
  names: string[],
  inspect: (actions: T[]) => Promise<T[]>,
  domains: ActionDomainDeps,
  refuse: (names: string[], error: unknown) => void,
): Promise<
  Array<{
    storedAction: T;
    action: T;
    destination: ActionDomainResolution;
    definitions?: ReturnType<typeof openapiToFunction>;
  }>
> {
  const checked = await Promise.all(
    stored.map(async (storedAction) => {
      try {
        const [action] = await inspect([storedAction]);
        const [destination] = await resolveActionDomains([action], domains);
        const definitions = destination.spec && openapiToFunction(destination.spec, true);
        return { storedAction, action, destination, definitions };
      } catch (error) {
        const owner = compileActionOwnership({
          actionId: storedAction.action_id,
          metadata: storedAction.metadata,
        });
        const affected = names.filter((name) => canActionOwnTool(name, owner));
        refuse(owner.domainKeys.size ? affected : names, error);
      }
    }),
  );
  return checked.filter((pair) => pair != null);
}
