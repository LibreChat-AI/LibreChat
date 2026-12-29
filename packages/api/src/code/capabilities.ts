import { logger } from '@librechat/data-schemas';
import {
  isCodeWorkspaceSelections,
  isLinkedWorktreeRoutingAllowed,
  canonicalizeCodeWorkspaceSelections,
  isCodeWorkspaceCheckoutAvailable,
} from 'librechat-data-provider';
import type { CodeWorkspaceSelection } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CodeEnvironmentConfig, CodeExecutionContext } from '~/agents/execution';
import type { createAppConfigService } from '~/app/service';
import type { CodeBridgeWorkerStatus } from './bridge';
import type { WorkerQuestion } from './worker';
import { resolveCodeExecutionContext } from '~/agents/execution';
import { getRunSecrets } from '~/agents/host/context';
export type { CodeWorkspaceSelectionErrorReason } from 'librechat-data-provider';
export { CodeWorkspaceSelectionError } from './errors';
import { CodeWorkspaceSelectionError } from './errors';
import { requireOwnAccess } from '~/agents/ownAccess';
import { normalizeCodeBaseURL } from './url';
import {
  CodeBridgeStatusError,
  createCodeBridgeStatusPoller,
  readCodeBridgeSecret,
} from './bridge';

export type CodeCapabilityConfigLoader = ReturnType<typeof createAppConfigService>['getAppConfig'];

const pollWorkerStatus = createCodeBridgeStatusPoller();

/** The worker's default label for native SRT workspace commands, optionally `:<command-policy-preset>`. */
const NATIVE_SANDBOX_PROFILE = 'anthropic-srt';

/**
 * Whether the worker reports the native SRT command sandbox, whose filesystem is
 * read-only outside the workspace and a private `$TMPDIR`. A custom operator
 * label is not recognized, so its description omits the claim.
 */
export function isNativeSandboxProfile(profile: string | undefined): boolean {
  return (
    profile === NATIVE_SANDBOX_PROFILE || profile?.startsWith(`${NATIVE_SANDBOX_PROFILE}:`) === true
  );
}

function canonicalWorkspaceSelections(
  selections: CodeWorkspaceSelection[],
): CodeWorkspaceSelection[] {
  return canonicalizeCodeWorkspaceSelections(selections);
}

function sameWorkspaceSelections(
  left: CodeWorkspaceSelection[],
  right: CodeWorkspaceSelection[],
): boolean {
  return (
    JSON.stringify(canonicalWorkspaceSelections(left)) ===
    JSON.stringify(canonicalWorkspaceSelections(right))
  );
}

async function readAuthorizedAttachedWorkerStatus(
  context: CodeExecutionContext,
  environments: readonly CodeEnvironmentConfig[] | undefined,
  getAppConfig: CodeCapabilityConfigLoader | undefined,
  bypassCache?: boolean,
): Promise<CodeBridgeWorkerStatus> {
  const { environmentId, bridgeWorkerId: workerId, baseUrl } = context;
  if (context.environmentType !== 'attached' || !workerId) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  const selected = environments?.find((env) => env.id === environmentId);
  if (!selected) throw new CodeWorkspaceSelectionError('worker_unavailable');
  /** Any computer but the deployment's is the person's: asked before anything is read of it. */
  if (selected.owner !== 'deployment') await requireOwnAccess();
  const question = { environmentId, workerId, baseUrl, bypassCache };
  const secrets = getRunSecrets();
  if (!secrets) return readWorkerStatus(question, environments, getAppConfig);
  const status = await secrets.worker(question);
  if (!status) throw new CodeWorkspaceSelectionError('worker_unavailable');
  return status;
}

/** Asks the bridge about a worker that is among these environments, with the operator's token. */
async function readWorkerStatus(
  { environmentId, workerId, baseUrl, bypassCache }: WorkerQuestion,
  environments: readonly CodeEnvironmentConfig[] | undefined,
  getAppConfig: CodeCapabilityConfigLoader | undefined,
): Promise<CodeBridgeWorkerStatus> {
  const selected = environments?.find((environment) => environment.id === environmentId);
  const controlPlaneId = selected?.controlPlaneId ?? selected?.id;
  const effectiveControlPlane = environments?.find(
    (environment) =>
      environment.id === controlPlaneId &&
      environment.type === 'attached' &&
      environment.owner === 'deployment',
  );
  if (!effectiveControlPlane || !getAppConfig) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  const deploymentConfig = await getAppConfig({ baseOnly: true });
  const controlPlane = deploymentConfig.endpoints?.agents?.statefulCodeSessions?.environments?.find(
    (environment) =>
      environment.id === controlPlaneId &&
      environment.type === 'attached' &&
      environment.owner === 'deployment',
  );
  if (
    !controlPlane ||
    (selected?.workerId ?? selected?.pairing?.workerId) !== workerId ||
    (selected?.owner === 'deployment' && controlPlane.pairing?.workerId !== workerId) ||
    normalizeCodeBaseURL(controlPlane.baseURL) !== normalizeCodeBaseURL(baseUrl)
  ) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  const tokenEnv = controlPlane.pairing?.tokenEnv;
  const token = tokenEnv == null ? undefined : readCodeBridgeSecret(tokenEnv)?.trim();
  if (!token) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  return await pollWorkerStatus({ baseURL: controlPlane.baseURL, workerId, token, bypassCache });
}

export type WorkerStatusReader = (
  question: WorkerQuestion,
  environments: readonly CodeEnvironmentConfig[] | undefined,
) => Promise<CodeBridgeWorkerStatus | null>;

/** For a run that executes elsewhere. Null where its user has no such worker or it cannot be reached. */
export const createWorkerStatusReader =
  (getAppConfig: CodeCapabilityConfigLoader): WorkerStatusReader =>
  async (question, environments) => {
    try {
      return await readWorkerStatus(question, environments, getAppConfig);
    } catch (error) {
      const isKnown = error instanceof CodeBridgeStatusError;
      if (!isKnown && !(error instanceof CodeWorkspaceSelectionError)) throw error;
      logger.warn('[codeCapabilities] A run got no status of a worker', { reason: error.reason });
      return null;
    }
  };

/** Resolves an immutable conversation selection into a live worker capability. */
export async function resolveCodeExecutionWorkspaceContext({
  context,
  requestedSelections,
  persistedSelections,
  requiresLiveCapabilities = true,
  verifyAllRoots = false,
  environments,
  getAppConfig,
}: {
  context: CodeExecutionContext;
  requestedSelections?: unknown;
  persistedSelections?: unknown;
  /** Only host-side execution batches may skip discovery; initialization requires it. */
  requiresLiveCapabilities?: boolean;
  /** Unattended admission verifies every selected source before sealing the decision. */
  verifyAllRoots?: boolean;
  environments?: readonly CodeEnvironmentConfig[];
  getAppConfig?: CodeCapabilityConfigLoader;
}): Promise<CodeExecutionContext> {
  if (context.environmentType !== 'attached') return context;
  if (
    persistedSelections !== undefined &&
    requestedSelections !== undefined &&
    (!isCodeWorkspaceSelections(persistedSelections) ||
      !isCodeWorkspaceSelections(requestedSelections) ||
      !sameWorkspaceSelections(persistedSelections, requestedSelections))
  ) {
    throw new CodeWorkspaceSelectionError('locked');
  }
  const rawSelections = persistedSelections ?? requestedSelections;
  if (rawSelections == null) {
    throw new CodeWorkspaceSelectionError('required');
  }
  if (!isCodeWorkspaceSelections(rawSelections)) {
    throw new CodeWorkspaceSelectionError('invalid');
  }
  const selection: CodeWorkspaceSelection | undefined = rawSelections.find(
    ({ environmentId }) => environmentId === context.environmentId,
  );
  if (selection == null) throw new CodeWorkspaceSelectionError('required');

  if (selection.checkout === 'source') {
    await requireOwnAccess();
  }
  if (!requiresLiveCapabilities) return context;

  let status: CodeBridgeWorkerStatus;
  try {
    status = await readAuthorizedAttachedWorkerStatus(
      context,
      environments,
      getAppConfig,
      verifyAllRoots,
    );
  } catch (error) {
    if (error instanceof CodeWorkspaceSelectionError) throw error;
    logger.warn(
      '[codeCapabilities] Worker workspace capabilities unavailable; workspace selection rejected',
      error instanceof CodeBridgeStatusError ? { reason: error.reason } : undefined,
    );
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  /** Named workspace tools enforce their roots independently of runtime sessions. */
  if (status.status !== 'ready') {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  if (!status.workspaces || !status.operations) {
    throw new CodeWorkspaceSelectionError('unsupported');
  }
  const workspaces = status.workspaces;
  const operations = status.operations;
  const resolve = (workspaceId: string): NonNullable<CodeExecutionContext['codeWorkspace']> => {
    const workspace = workspaces.find(({ id }) => id === workspaceId);
    if (!workspace) {
      throw new CodeWorkspaceSelectionError('missing');
    }
    const supportsIsolation = workspace.workspaceInstances?.includes('git_worktree') === true;
    if (
      !isCodeWorkspaceCheckoutAvailable(
        selection,
        workspace,
        context.codeEnvironmentConfigSchema?.workspaces?.allowCheckoutSelection === true,
      ) ||
      (selection.checkout === 'isolated' && !context.conversationWorkspaceInstanceId)
    ) {
      throw new CodeWorkspaceSelectionError('unsupported');
    }
    const usesIsolation =
      selection.checkout !== 'source' &&
      supportsIsolation &&
      context.conversationWorkspaceInstanceId;
    return {
      ...selection,
      workspaceId,
      operations: [...(workspace.operations ?? operations)],
      ...(usesIsolation ? { workspaceInstanceId: context.conversationWorkspaceInstanceId } : {}),
      ...(isLinkedWorktreeRoutingAllowed(
        context.codeEnvironmentConfigSchema?.workspaces?.linkedWorktrees,
      ) &&
      workspace.workspaceScopes?.includes('git_linked_worktree') &&
      !usesIsolation
        ? { linkedWorktrees: true }
        : {}),
      ...(isNativeSandboxProfile(status.sandboxProfile) ? { nativeSandbox: true } : {}),
      ...(status.maxCommandTimeoutMs == null
        ? {}
        : { maxCommandTimeoutMs: status.maxCommandTimeoutMs }),
      ...(status.editFileFeatures?.length
        ? { editFileFeatures: [...status.editFileFeatures] }
        : {}),
      ...(status.commandFeatures?.includes('detached') === true &&
      context.codeEnvironmentConfigSchema?.workspaces?.detachedCommands !== false
        ? { detachedCommands: true }
        : {}),
      ...(status.commandSecrets != null &&
      context.codeEnvironmentConfigSchema?.workspaces?.commandSecrets !== false
        ? { commandSecrets: true }
        : {}),
      ...(workspace.instructions ? { instructions: workspace.instructions } : {}),
      ...(workspace.environment ? { environment: workspace.environment } : {}),
    };
  };
  const primary = resolve(selection.workspaceId);
  const additional = selection.additionalWorkspaceIds;
  const allowed =
    context.codeEnvironmentConfigSchema?.workspaces?.allowAdditionalWorkspaces === true;
  if (verifyAllRoots && additional?.length && !allowed)
    throw new CodeWorkspaceSelectionError('unsupported');
  const additionalCodeWorkspaces = (allowed ? additional : undefined)?.flatMap((id) => {
    try {
      return [resolve(id)];
    } catch (error) {
      if (!verifyAllRoots && error instanceof CodeWorkspaceSelectionError) return [];
      throw error;
    }
  });
  if (
    !primary.workspaceInstanceId ||
    additionalCodeWorkspaces?.some((workspace) => !workspace.workspaceInstanceId)
  ) {
    await requireOwnAccess();
  }
  return {
    ...context,
    codeWorkspace: primary,
    ...(additionalCodeWorkspaces?.length || context.additionalCodeWorkspaces
      ? { additionalCodeWorkspaces }
      : {}),
  };
}

/** Whether fresh worker status confirms `git_worktree` isolation for the selected workspace(s). */
export async function hasIsolatedAttachedCheckout({
  environment,
  environments,
  selection,
  getAppConfig,
}: {
  environment: CodeEnvironmentConfig;
  environments?: readonly CodeEnvironmentConfig[];
  selection?: CodeWorkspaceSelection;
  getAppConfig?: CodeCapabilityConfigLoader;
}): Promise<boolean> {
  const bridgeWorkerId = environment.workerId ?? environment.pairing?.workerId;
  if (
    selection?.checkout === 'source' ||
    environment.owner !== 'deployment' ||
    !getAppConfig ||
    !bridgeWorkerId
  )
    return false;
  try {
    const status = await readAuthorizedAttachedWorkerStatus(
      {
        baseUrl: environment.baseURL.trim().replace(/\/+$/, ''),
        codeSessionKey: '',
        executionProfile: 'stateful',
        statefulSessions: true,
        environmentId: environment.id,
        environmentType: 'attached',
        bridgeWorkerId,
      },
      environments,
      getAppConfig,
      true,
    );
    if (status.status !== 'ready' || !status.workspaces?.length) return false;
    const hasWorktree = (id: string) =>
      status.workspaces?.find((w) => w.id === id)?.workspaceInstances?.includes('git_worktree') ===
      true;
    if (!selection)
      return status.workspaces.every((w) => w.workspaceInstances?.includes('git_worktree'));
    const extra =
      environment.configSchema?.workspaces?.allowAdditionalWorkspaces === true
        ? (selection.additionalWorkspaceIds ?? [])
        : [];
    return hasWorktree(selection.workspaceId) && extra.every(hasWorktree);
  } catch {
    return false;
  }
}

/** Uses the same principal-scoped routing and live registry as interactive attached code. */
export async function validateScheduleWorkspaceSources({
  selections,
  userId,
  conversationId,
  appConfig,
  getAppConfig,
  codeExecutionAvailable,
  statefulSessionsAvailable,
}: {
  selections: CodeWorkspaceSelection[];
  userId: string;
  conversationId: string;
  appConfig?: Pick<AppConfig, 'endpoints'>;
  codeExecutionAvailable: boolean;
  statefulSessionsAvailable: boolean;
  getAppConfig: CodeCapabilityConfigLoader;
}): Promise<void> {
  if (!codeExecutionAvailable || !statefulSessionsAvailable)
    throw new CodeWorkspaceSelectionError('unsupported');
  const environments = appConfig?.endpoints?.agents?.statefulCodeSessions?.environments;
  // One fail-closed base policy read for all selected environments.
  const base = getAppConfig({ baseOnly: true, failClosed: true });
  await Promise.all([
    base,
    ...selections.map(async (selection) => {
      if (
        !environments?.some(({ id, type }) => id === selection.environmentId && type === 'attached')
      )
        throw new CodeWorkspaceSelectionError('invalid');
      const context = resolveCodeExecutionContext({
        statefulSessions: true,
        environmentId: selection.environmentId,
        environments,
        userId,
        conversationId,
      });
      await resolveCodeExecutionWorkspaceContext({
        context,
        environments,
        requestedSelections: [selection],
        getAppConfig: () => base,
        verifyAllRoots: true,
      });
    }),
  ]);
}

/** Require explicit capability support for the selected execution route. */
export async function supportsProgrammaticCodeExecution(
  context?: CodeExecutionContext,
  environments?: readonly CodeEnvironmentConfig[],
  getAppConfig?: CodeCapabilityConfigLoader,
): Promise<boolean> {
  if (context?.environmentType !== 'attached') return true;
  try {
    const status = await readAuthorizedAttachedWorkerStatus(context, environments, getAppConfig);
    if (context.codeWorkspace != null) {
      const selected = context.codeWorkspace;
      const workspace = status.workspaces?.find(({ id }) => id === selected.workspaceId);
      return (
        status.status === 'ready' &&
        selected.environmentId === context.environmentId &&
        selected.operations.includes('execute_command') &&
        workspace != null &&
        (workspace.operations ?? status.operations)?.includes('execute_command') === true &&
        status.programmaticLanguages?.includes('bash') === true
      );
    }
    return (
      status.status === 'ready' &&
      status.statefulWorkspace === true &&
      status.runtimes?.includes('bash') === true
    );
  } catch {
    logger.warn('[codeCapabilities] Worker capabilities unavailable; programmatic Bash disabled');
    return false;
  }
}
