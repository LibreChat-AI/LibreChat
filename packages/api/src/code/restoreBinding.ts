import { restoreBindingFingerprint } from '@librechat/data-schemas';
import type {
  RestoreBindingGrant,
  RestoreBindingRequest,
  RestoreBindingScope,
  RestoreBindingStore,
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
type Conversation = NonNullable<Awaited<ReturnType<RestoreBindingStore['readForRun']>>>;

/** Read the fenced, owner-only snapshot and run normal capability checks before applying the
 * persisted selector to the primary checkout. Pairing identity is not in environment config;
 * the opt-in host must independently prove it is still current, with no deployment fallback. */
export async function resolveRestoreBindingRun({
  scope: input,
  store,
  environments,
  getAppConfig,
  pairingIsCurrent,
}: Routing & {
  scope: RestoreBindingScope;
  store: Pick<RestoreBindingStore, 'readForRun'>;
  pairingIsCurrent(
    scope: RestoreBindingScope,
    lane: NonNullable<Conversation['codeRestoredLane']>,
  ): Promise<boolean>;
}): Promise<CodeExecutionContext | null> {
  const scope = structuredClone(input);
  const conversation = await store.readForRun(scope);
  if (conversation?.codeEnvironmentMode !== 'attached') return null;
  const selection = conversation.codeWorkspaces?.[0];
  if (
    !selection ||
    conversation.codeWorkspaces?.length !== 1 ||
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
    workspaceSelections: conversation.codeWorkspaces,
  });
  if (context.environmentType !== 'attached' || context.environmentId !== selection.environmentId) {
    throw new CodeWorkspaceSelectionError('worker_unavailable');
  }
  const lane = conversation.codeRestoredLane;
  if (lane != null) {
    const environment = environments?.find(({ id }) => id === selection.environmentId);
    if (
      lane.environmentId !== selection.environmentId ||
      lane.checkout !== selection.workspaceId ||
      lane.worker !== context.bridgeWorkerId ||
      environment?.owner !== 'principal' ||
      lane.controlPlane !== environment.controlPlaneId ||
      !/^[a-f0-9]{64}$/.test(lane.incarnation) ||
      !(await pairingIsCurrent(structuredClone(scope), structuredClone(lane)))
    ) {
      throw new CodeWorkspaceSelectionError('worker_unavailable');
    }
  }
  const resolved = await resolveCodeExecutionWorkspaceContext({
    context,
    persistedSelections: conversation.codeWorkspaces,
    environments,
    getAppConfig,
  });
  if (lane == null) return resolved;
  const workspace = resolved.codeWorkspace;
  if (workspace?.workspaceInstanceId == null) throw new CodeWorkspaceSelectionError('unsupported');
  return { ...resolved, codeWorkspace: { ...workspace, workspaceInstanceId: lane.incarnation } };
}
