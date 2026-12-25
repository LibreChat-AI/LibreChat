import { restoreBindingFingerprint } from '@librechat/data-schemas';
import type {
  RestoreBindingGrant,
  RestoreBindingRequest,
  RestoreBindingScope,
  RestoreBindingStore,
  RestoreRunAdmission,
} from '@librechat/data-schemas';
import type { CodeExecutionContext } from '~/agents/execution';
import { CodeWorkspaceSelectionError, resolveCodeExecutionWorkspaceContext } from './capabilities';
import { resolveCodeExecutionContext } from '~/agents/execution';

interface Ports<Context> {
  store: RestoreBindingStore;
  /** Exact owner, tenant, checkout, pairing, source and intent; never a generic worker bearer. */
  authorize(context: Context, request: RestoreBindingRequest): Promise<boolean>;
  /** Independent verification of the worker's terminal evidence, after reserve and before replace.
   * A dark admission outcome or an acknowledgement of target creation is not evidence. */
  verify(context: Context, grant: RestoreBindingGrant): Promise<RestoreBindingGrant | null>;
}

/** Opt-in service only. No live ingress calls either this contract or its route resolver. */
export function createRestoreBinding<Context>({ store, authorize, verify }: Ports<Context>) {
  return {
    async reserve(context: Context, input: RestoreBindingRequest) {
      const request = structuredClone(input);
      return (await authorize(context, structuredClone(request))) ? store.reserve(request) : null;
    },
    /** False is not proof that the write failed or that worker cleanup is safe. */
    async isCommitted(context: Context, input: RestoreBindingGrant): Promise<boolean> {
      const grant = structuredClone(input);
      return (
        (await authorize(context, structuredClone(grant.request))) &&
        (await store.isCommitted(grant))
      );
    },
    async replace(context: Context, input: RestoreBindingGrant) {
      const grant = structuredClone(input);
      const receipt = await verify(context, structuredClone(grant));
      if (
        receipt == null ||
        receipt.token !== grant.token ||
        restoreBindingFingerprint(receipt.request) !== restoreBindingFingerprint(grant.request) ||
        !(await authorize(context, structuredClone(grant.request)))
      ) {
        return { ok: false, error: { code: 'unverified' } } as const;
      }
      return (await store.replace(grant))
        ? ({ ok: true } as const)
        : ({ ok: false, error: { code: 'conflict' } } as const);
    },
  };
}

type Routing = Pick<
  Parameters<typeof resolveCodeExecutionWorkspaceContext>[0],
  'environments' | 'getAppConfig'
>;
/** Build a route only from the winning claim's snapshot. The caller keeps the grant even if
 * capability or pairing checks fail; routing failure is not durable drain evidence. */
export async function resolveRestoreBindingRun({
  admission,
  environments,
  getAppConfig,
  pairingIsCurrent,
}: Routing & {
  admission: RestoreRunAdmission;
  pairingIsCurrent(
    scope: RestoreBindingScope,
    lane: RestoreRunAdmission['grant']['request']['expected']['lane'],
  ): Promise<boolean>;
}): Promise<CodeExecutionContext> {
  const { grant, binding } = structuredClone(admission);
  const { scope, expected } = grant.request;
  const selection = binding.codeWorkspaces?.[0];
  if (
    binding.codeEnvironmentMode !== 'attached' ||
    !selection ||
    binding.codeWorkspaces?.length !== 1 ||
    selection.checkout !== 'isolated' ||
    selection.agentIds != null ||
    selection.additionalWorkspaceIds != null
  ) {
    throw new CodeWorkspaceSelectionError('invalid');
  }
  const context = resolveCodeExecutionContext({
    statefulSessions: true,
    environment: 'conversation',
    environmentId: selection.environmentId,
    environments,
    userId: scope.user,
    conversationId: scope.conversationId,
    workspaceSelections: binding.codeWorkspaces,
  });
  if (context.environmentType !== 'attached' || context.environmentId !== selection.environmentId) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  const lane = expected.lane;
  const environment = environments?.find(({ id }) => id === selection.environmentId);
  if (
    lane.checkout !== selection.workspaceId ||
    lane.worker !== context.bridgeWorkerId ||
    environment?.owner !== 'principal' ||
    lane.controlPlane !== environment.controlPlaneId ||
    !(await pairingIsCurrent(scope, structuredClone(lane)))
  ) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  const resolved = await resolveCodeExecutionWorkspaceContext({
    context,
    persistedSelections: binding.codeWorkspaces,
    environments,
    getAppConfig,
  });
  const workspace = resolved.codeWorkspace;
  if (workspace?.workspaceInstanceId == null) throw new CodeWorkspaceSelectionError('unsupported');
  const incarnation = binding.codeRestoredLane?.incarnation ?? workspace.workspaceInstanceId;
  if (incarnation !== lane.incarnation) throw new CodeWorkspaceSelectionError('invalid');
  return { ...resolved, codeWorkspace: { ...workspace, workspaceInstanceId: incarnation } };
}
