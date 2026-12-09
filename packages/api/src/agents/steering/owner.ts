import { SYSTEM_TENANT_ID, tenantStorage } from '@librechat/data-schemas';
import {
  PermissionBits,
  Permissions,
  PermissionTypes,
  ResourceType,
} from 'librechat-data-provider';
import type { OpenAIClientOptions, FallbackConfig, Run, IState } from '@librechat/agents';
import type { AllMethods } from '@librechat/data-schemas';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { checkAccess } from '~/middleware/access';
import { createLiveSteerApproval } from './live';

type Approval = Parameters<typeof createLiveSteerApproval>;
type Result = Awaited<ReturnType<typeof createLiveSteerApproval>>;
type Consume = Extract<Result, { ok: true }>['consume'];
const owned = new WeakMap<Consume, number>();

export function isOwnedLiveSteerApproval(consume: Consume, expiresAt: number): boolean {
  return Number.isSafeInteger(expiresAt) && owned.get(consume) === expiresAt;
}
type Methods = Pick<
  AllMethods,
  'getUserById' | 'getRoleByName' | 'getAgent' | 'getUserPrincipals' | 'findAccessibleResources'
>;
type Jobs = Pick<GenerationJobManagerClass, 'readLiveSteerExecution' | 'getJobStore'>;

/** Configured primary route of this graph invocation, not a wire or spend attestation. */
function publishLiveSteerGraph(
  jobs: Pick<GenerationJobManagerClass, 'publishLiveSteerExecution'>,
  run: Pick<Run<IState>, 'Graph'>,
  input: {
    conversationId?: string;
    createdAt?: number;
    executionId?: string;
    executionOwnerId?: string;
    userId?: string;
    tenantId?: string;
    signal: AbortSignal;
  },
): (() => void) | undefined {
  const { conversationId, createdAt, executionId, executionOwnerId, userId, tenantId, signal } =
    input;
  if (
    !conversationId ||
    createdAt == null ||
    !executionId ||
    !executionOwnerId ||
    !userId ||
    !tenantId
  ) {
    return undefined;
  }
  const graph = run.Graph;
  if (graph == null || graph.overrideModel != null || graph.agentContexts?.size !== 1)
    return undefined;
  const agent = graph.agentContexts.values().next().value;
  if (agent == null || agent.provider !== 'openAI') return undefined;
  const options = agent.clientOptions as
    | (OpenAIClientOptions & { fallbacks?: FallbackConfig[] })
    | undefined;
  const model = options?.model;
  if (
    typeof model !== 'string' ||
    !model ||
    options?.useResponsesApi === true ||
    options?.fallbacks?.length
  ) {
    return undefined;
  }
  return jobs.publishLiveSteerExecution({
    conversationId,
    createdAt,
    executionId,
    executionOwnerId,
    userId,
    tenantId,
    signal,
    agentId: agent.agentId,
    provider: agent.provider,
    model,
  });
}

/** Keep the local proof open only while the initial graph is executing. */
export async function withLiveSteerGraph<T>(
  jobs: Parameters<typeof publishLiveSteerGraph>[0],
  run: Parameters<typeof publishLiveSteerGraph>[1],
  input: Parameters<typeof publishLiveSteerGraph>[2],
  invoke: () => Promise<T>,
): Promise<T> {
  const unpublish = publishLiveSteerGraph(jobs, run, input);
  try {
    return await invoke();
  } finally {
    unpublish?.();
  }
}

export function readLiveSteerAccess(
  db: Methods,
  owner: { id: string; tenantId: string },
  agentId: string,
): Promise<{ agentId: string; tenantId: string; allowed: boolean } | null> {
  const { id: userId, tenantId } = owner;
  if (!/^[a-f\d]{24}$/i.test(userId) || tenantId === SYSTEM_TENANT_ID || tenantId === '_') {
    return Promise.resolve(null);
  }
  return tenantStorage.run({ tenantId, userId }, async () => {
    const [user, agent] = await Promise.all([
      db.getUserById(userId, 'role tenantId idOnTheSource'),
      db.getAgent({ id: agentId, tenantId }, { _id: 1, id: 1, tenantId: 1 }),
    ]);
    if (
      user?.tenantId !== tenantId ||
      String(user._id) !== userId ||
      agent?.tenantId !== tenantId ||
      agent.id !== agentId
    ) {
      return null;
    }
    const [use, principals] = await Promise.all([
      checkAccess({
        user,
        permissionType: PermissionTypes.AGENTS,
        permissions: [Permissions.USE],
        getRoleByName: db.getRoleByName,
      }),
      db.getUserPrincipals({
        userId,
        role: user.role,
        idOnTheSource: user.idOnTheSource ?? null,
      }),
    ]);
    if (!use || principals.length === 0) return null;
    const allowed = await db.findAccessibleResources(
      principals,
      ResourceType.AGENT,
      PermissionBits.VIEW,
      [agent._id],
      true,
    );
    return {
      agentId,
      tenantId,
      allowed: allowed.some((id) => String(id) === String(agent._id)),
    };
  });
}

/** Conservative ACL: AGENTS:USE and a current VIEW grant, with no capability bypass. */
export async function createOwnedLiveSteerApproval(
  actor: Approval[0],
  scope: Approval[1],
  expiresAt: Approval[2],
  jobs: Jobs,
  db: Methods,
): ReturnType<typeof createLiveSteerApproval> {
  // Read through the manager on each check so a reconfigured manager can't use an old store.
  const approval = await createLiveSteerApproval(actor, scope, expiresAt, {
    store: { getJob: (id) => jobs.getJobStore().getJob(id) },
    readExecution: (id) => jobs.readLiveSteerExecution(id),
    readAccess: (owner, agentId) => readLiveSteerAccess(db, owner, agentId),
  });
  if (approval.ok) owned.set(approval.consume, expiresAt);
  return approval;
}
