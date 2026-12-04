import {
  DEFAULT_AGENT_CODE_ENVIRONMENT_CHOICES,
  Tools,
  resolveAllowedStatefulCodeEnvironments,
} from 'librechat-data-provider';
import type { ServerRequest } from '~/types';

interface AgentWorkspaceUpdate extends AgentWorkspaceConfiguration {
  tools?: readonly string[];
  [key: string]: unknown;
}

interface AgentWorkspaceEnvironment {
  id: string;
  type?: string;
}

interface AgentWorkspaceConfiguration {
  stateful_code_sessions?: boolean;
  stateful_code_environment?: string | null;
  code_environment_id?: string | null;
  code_environment_ids?: string[];
  code_workspace_id?: string;
  code_additional_workspace_ids?: string[];
}

export const AGENT_WORKSPACE_ATTACHED_ENVIRONMENT_ERROR =
  'Code workspace defaults require an explicit attached code environment';

const AGENT_ADDITIONAL_WORKSPACES_ERROR =
  'Additional workspace defaults require distinct workspaces on an enabled attached machine with an explicit default workspace';

export function isActiveAgentWorkspaceConfiguration(
  configuration?: AgentWorkspaceConfiguration,
): boolean {
  return configuration?.stateful_code_sessions === true;
}

/** Resolve workspace fields according to the version restore persistence contract. */
export function resolveAgentWorkspaceRestoreConfiguration({
  version,
  current,
}: {
  version: AgentWorkspaceConfiguration;
  current: AgentWorkspaceConfiguration;
}): AgentWorkspaceConfiguration {
  return {
    stateful_code_sessions: Object.prototype.hasOwnProperty.call(version, 'stateful_code_sessions')
      ? version.stateful_code_sessions
      : current.stateful_code_sessions,
    stateful_code_environment: Object.prototype.hasOwnProperty.call(
      version,
      'stateful_code_environment',
    )
      ? version.stateful_code_environment
      : current.stateful_code_environment,
    code_environment_id: Object.prototype.hasOwnProperty.call(version, 'code_environment_id')
      ? version.code_environment_id
      : undefined,
    code_workspace_id: Object.prototype.hasOwnProperty.call(version, 'code_workspace_id')
      ? version.code_workspace_id
      : undefined,
    code_additional_workspace_ids: version.code_additional_workspace_ids,
    code_environment_ids: Object.prototype.hasOwnProperty.call(version, 'code_environment_ids')
      ? version.code_environment_ids
      : undefined,
  };
}

/** Stable codes for an agent code-environment write the deployment refuses. */
export type AgentCodeEnvironmentError =
  | { code: 'code_environment_choices_exceeded'; details: { maximum: number } }
  | { code: 'code_environment_choices_unauthorized' }
  | { code: 'code_workspace_environment_required' }
  | { code: 'code_environment_not_configured'; details: { environmentId: string } }
  | { code: 'code_environment_not_allowed'; details: { environment: string } }
  | { code: 'code_additional_workspaces_invalid' };

/** `ok: false` carries the refusal; it never throws for a refused configuration. */
export type AgentCodeEnvironmentValidation =
  | { ok: true }
  | { ok: false; error: AgentCodeEnvironmentError };

export interface StatefulCodeEnvironmentInput {
  enabled?: boolean;
  environment?: string | null;
  environmentId?: string | null;
  /** True when the write selects or changes `code_environment_id`. */
  environmentIdSelected?: boolean;
  workspaceId?: string;
  currentWorkspaceId?: string;
  currentEnvironmentId?: string | null;
  environmentIds?: readonly string[];
}

type AgentWorkspaceConfig = ServerRequest['config'];

const VALID: AgentCodeEnvironmentValidation = { ok: true };

/** Maps a code-environment refusal to the HTTP status and body the agent routes send. */
export function agentCodeEnvironmentErrorResponse(error: AgentCodeEnvironmentError): {
  status: 400 | 403;
  body: { error: string };
} {
  switch (error.code) {
    case 'code_environment_choices_exceeded':
      return {
        status: 400,
        body: {
          error: `Agent machine choices exceed the configured maximum of ${error.details.maximum}`,
        },
      };
    case 'code_environment_choices_unauthorized':
      return {
        status: 403,
        body: {
          error: 'One or more agent machine choices are not authorized attached environments',
        },
      };
    case 'code_workspace_environment_required':
      return { status: 400, body: { error: AGENT_WORKSPACE_ATTACHED_ENVIRONMENT_ERROR } };
    case 'code_environment_not_configured':
      return {
        status: 400,
        body: {
          error: `Stateful code environment is not configured: ${error.details.environmentId}`,
        },
      };
    case 'code_environment_not_allowed':
      return {
        status: 403,
        body: {
          error: `Stateful code environment is not allowed by this deployment: ${error.details.environment}`,
        },
      };
    case 'code_additional_workspaces_invalid':
      return { status: 400, body: { error: AGENT_ADDITIONAL_WORKSPACES_ERROR } };
  }
}

/** Validate all new references against the request's already-loaded, principal-scoped config
 * before the persistence layer acquires deletion reservations. Unrelated edits omit the list. */
export function validateAgentCodeEnvironmentAllowlist(
  config: AgentWorkspaceConfig,
  environmentIds?: readonly string[],
): AgentCodeEnvironmentValidation {
  if (environmentIds == null) return VALID;
  const policy = config?.endpoints?.agents?.statefulCodeSessions;
  const maximum = policy?.maxEnvironmentChoices ?? DEFAULT_AGENT_CODE_ENVIRONMENT_CHOICES;
  if (environmentIds.length > maximum) {
    return {
      ok: false,
      error: { code: 'code_environment_choices_exceeded', details: { maximum } },
    };
  }
  for (const id of environmentIds) {
    const environment = policy?.environments?.find((candidate) => candidate.id === id);
    if (
      environment?.type !== 'attached' ||
      (environment.pairing?.allowPrincipalWorkers === true &&
        environment.pairing.workerId == null &&
        environment.workerId == null)
    ) {
      return { ok: false, error: { code: 'code_environment_choices_unauthorized' } };
    }
  }
  return VALID;
}

/** Shared create/update/duplicate/restore policy. Callers pass the request's loaded config and
 * map a refusal with `agentCodeEnvironmentErrorResponse`; routing authorization stays upstream. */
export function validateStatefulCodeEnvironment(
  config: AgentWorkspaceConfig,
  {
    enabled,
    environment,
    environmentId,
    environmentIdSelected = false,
    workspaceId,
    currentWorkspaceId,
    currentEnvironmentId,
    environmentIds,
  }: StatefulCodeEnvironmentInput,
): AgentCodeEnvironmentValidation {
  const allowlist = validateAgentCodeEnvironmentAllowlist(config, environmentIds);
  if (!allowlist.ok) return allowlist;
  const policy = config?.endpoints?.agents?.statefulCodeSessions;
  const configuredEnvironments = policy?.environments ?? [];
  const workspaceValidation = validateAgentWorkspaceDefaultBinding({
    workspaceId,
    environmentId,
    currentWorkspaceId,
    currentEnvironmentId,
    environments: configuredEnvironments,
  });
  if (!workspaceValidation.valid) {
    return { ok: false, error: { code: 'code_workspace_environment_required' } };
  }
  if (enabled !== true && !environmentIdSelected) return VALID;
  if (environmentId != null) {
    const configured = configuredEnvironments.find((candidate) => candidate.id === environmentId);
    if (
      configured == null ||
      (configured.pairing?.allowPrincipalWorkers === true &&
        configured.pairing.workerId == null &&
        configured.workerId == null)
    ) {
      return {
        ok: false,
        error: { code: 'code_environment_not_configured', details: { environmentId } },
      };
    }
  }
  if (enabled !== true) return VALID;
  const resolvedEnvironment = environment ?? 'user';
  if (
    resolveAllowedStatefulCodeEnvironments(policy?.allowedEnvironments).includes(
      resolvedEnvironment as 'user' | 'agent-user' | 'conversation',
    )
  )
    return VALID;
  return {
    ok: false,
    error: { code: 'code_environment_not_allowed', details: { environment: resolvedEnvironment } },
  };
}

export function shouldValidateAgentWorkspaceDefaultBinding({
  workspaceId,
  environmentId,
  currentWorkspaceId,
  currentEnvironmentId,
}: {
  workspaceId?: string;
  environmentId?: string | null;
  currentWorkspaceId?: string;
  currentEnvironmentId?: string | null;
}): boolean {
  return Boolean(
    workspaceId &&
      (workspaceId !== currentWorkspaceId ||
        (environmentId ?? undefined) !== (currentEnvironmentId ?? undefined)),
  );
}

/** Validate only a newly selected or rebound machine-scoped workspace default. */
export function validateAgentWorkspaceDefaultBinding({
  workspaceId,
  environmentId,
  currentWorkspaceId,
  currentEnvironmentId,
  environments,
}: {
  workspaceId?: string;
  environmentId?: string | null;
  currentWorkspaceId?: string;
  currentEnvironmentId?: string | null;
  environments?: readonly AgentWorkspaceEnvironment[];
}): { valid: true } | { valid: false; error: string } {
  if (
    !shouldValidateAgentWorkspaceDefaultBinding({
      workspaceId,
      environmentId,
      currentWorkspaceId,
      currentEnvironmentId,
    })
  ) {
    return { valid: true };
  }

  const configuredEnvironment = environments?.find(
    (environment) => environment.id === (environmentId ?? undefined),
  );
  if (configuredEnvironment?.type === 'attached') {
    return { valid: true };
  }

  return { valid: false, error: AGENT_WORKSPACE_ATTACHED_ENVIRONMENT_ERROR };
}

/** Agent defaults suggest existing workspace selections; they grant no worker access. */
export function validateAgentAdditionalWorkspaceDefaults(
  config: AgentWorkspaceConfig,
  configuration: AgentWorkspaceConfiguration,
  current?: AgentWorkspaceConfiguration,
): AgentCodeEnvironmentValidation {
  const ids = configuration.code_additional_workspace_ids ?? current?.code_additional_workspace_ids;
  if (!ids?.length) return VALID;
  const primary = configuration.code_workspace_id ?? current?.code_workspace_id;
  const environmentId =
    configuration.code_environment_id === undefined
      ? current?.code_environment_id
      : configuration.code_environment_id;
  if (
    primary === current?.code_workspace_id &&
    environmentId === current?.code_environment_id &&
    ids.every((id) => current?.code_additional_workspace_ids?.includes(id))
  ) {
    return VALID;
  }
  const environment = config?.endpoints?.agents?.statefulCodeSessions?.environments?.find(
    ({ id }) => id === environmentId,
  );
  if (
    !primary ||
    ids.includes(primary) ||
    environment?.type !== 'attached' ||
    environment.configSchema?.workspaces?.allowAdditionalWorkspaces !== true ||
    (environment.pairing?.allowPrincipalWorkers === true &&
      environment.pairing.workerId == null &&
      environment.workerId == null)
  ) {
    return { ok: false, error: { code: 'code_additional_workspaces_invalid' } };
  }
  return VALID;
}

/** Clear machine-scoped defaults when their binding changes without a replacement. */
export function reconcileAgentWorkspaceDefault<T extends AgentWorkspaceUpdate>({
  update,
  request,
  currentEnvironmentId,
  currentAdditionalWorkspaceIds,
}: {
  update: T;
  request: AgentWorkspaceUpdate;
  currentEnvironmentId?: string | null;
  currentAdditionalWorkspaceIds?: string[];
}): T {
  const changesEnvironment =
    Object.prototype.hasOwnProperty.call(request, 'code_environment_id') &&
    request.code_environment_id !== currentEnvironmentId;
  let next = update;
  if (changesEnvironment && !Object.prototype.hasOwnProperty.call(request, 'code_workspace_id')) {
    next = { ...next, code_workspace_id: '' };
  }
  if (
    !Object.prototype.hasOwnProperty.call(request, 'code_additional_workspace_ids') &&
    currentAdditionalWorkspaceIds?.length
  ) {
    if (changesEnvironment || next.code_workspace_id === '') {
      next = { ...next, code_additional_workspace_ids: [] };
    } else if (
      next.code_workspace_id &&
      currentAdditionalWorkspaceIds.includes(next.code_workspace_id)
    ) {
      next = {
        ...next,
        code_additional_workspace_ids: currentAdditionalWorkspaceIds.filter(
          (id) => id !== next.code_workspace_id,
        ),
      };
    }
  }
  return next;
}

/** Whether an update needs the stored agent to interpret its workspace fields. */
export function includesAgentWorkspaceConfiguration(update: AgentWorkspaceConfiguration): boolean {
  return (
    update.stateful_code_sessions !== undefined ||
    update.stateful_code_environment !== undefined ||
    update.code_environment_id !== undefined ||
    update.code_workspace_id !== undefined ||
    update.code_additional_workspace_ids !== undefined
  );
}

/** Reconcile and validate an agent update against its existing workspace configuration.
 * `ok: false` carries the refusal; callers map it with `agentCodeEnvironmentErrorResponse`. */
export function prepareAgentWorkspaceUpdate<T extends AgentWorkspaceUpdate>(
  config: AgentWorkspaceConfig,
  request: AgentWorkspaceUpdate,
  update: T,
  current: AgentWorkspaceUpdate,
): { ok: true; value: T } | { ok: false; error: AgentCodeEnvironmentError } {
  const environmentChanged =
    update.code_environment_id !== undefined &&
    update.code_environment_id !== current.code_environment_id;
  const next = reconcileAgentWorkspaceDefault({
    update,
    request,
    currentEnvironmentId: current.code_environment_id,
    currentAdditionalWorkspaceIds: current.code_additional_workspace_ids,
  });
  const environmentId =
    next.code_environment_id === null
      ? undefined
      : (next.code_environment_id ?? current.code_environment_id);
  const workspaceId = next.code_workspace_id ?? current.code_workspace_id;
  const statefulChanged =
    (next.stateful_code_sessions !== undefined &&
      (next.stateful_code_sessions === true) !== (current.stateful_code_sessions === true)) ||
    (next.stateful_code_environment !== undefined &&
      (next.stateful_code_environment ?? 'user') !==
        (current.stateful_code_environment ?? 'user')) ||
    environmentChanged;
  const workspaceChanged =
    (next.code_workspace_id !== undefined || next.code_additional_workspace_ids !== undefined) &&
    shouldValidateAgentWorkspaceDefaultBinding({
      workspaceId,
      environmentId,
      currentWorkspaceId: current.code_workspace_id,
      currentEnvironmentId: current.code_environment_id,
    });
  const activatesCode =
    next.tools?.includes(Tools.execute_code) === true &&
    current.tools?.includes(Tools.execute_code) !== true;

  if (statefulChanged || workspaceChanged || activatesCode) {
    const environment = validateStatefulCodeEnvironment(config, {
      enabled: next.stateful_code_sessions ?? current.stateful_code_sessions,
      environment: next.stateful_code_environment ?? current.stateful_code_environment,
      environmentId,
      environmentIdSelected: environmentChanged,
      workspaceId,
      currentWorkspaceId: current.code_workspace_id,
      currentEnvironmentId: current.code_environment_id,
    });
    if (!environment.ok) return environment;
  }
  if (
    next.code_workspace_id !== undefined ||
    next.code_additional_workspace_ids !== undefined ||
    environmentChanged
  ) {
    const additional = validateAgentAdditionalWorkspaceDefaults(config, next, current);
    if (!additional.ok) return additional;
  }
  return { ok: true, value: next };
}
