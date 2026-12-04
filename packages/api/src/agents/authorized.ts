import { getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';

export interface PrimaryAgentRequest {
  user?: { id?: string; role?: string; tenantId?: string } | null;
  tenantId?: string;
  resumeReplayed?: boolean;
}

type StoredAgent = Agent & { tenantId?: string | null; version: number };
type Remember = (id: string, agent?: StoredAgent) => void;

interface Approval {
  agent: StoredAgent;
  userId: string;
  role?: string;
  tenantId?: string;
}

const approvals = new WeakMap<PrimaryAgentRequest, Approval>();

/** Capture the authority before the ACL lookup; publish only its successful resolution. */
export function beginPrimaryAgentAccess(req: PrimaryAgentRequest): Remember {
  approvals.delete(req);
  const { id: userId, role, tenantId: userTenant } = req.user ?? {};
  const tenantId = getTenantId();
  if (
    !userId ||
    req.resumeReplayed ||
    tenantId === SYSTEM_TENANT_ID ||
    (req.tenantId ?? userTenant ?? undefined) !== tenantId ||
    (userTenant != null && userTenant !== tenantId)
  ) {
    return () => {};
  }

  return (id: string, agent?: StoredAgent) => {
    if (agent?.id === id && (agent.tenantId || undefined) === tenantId) {
      approvals.set(req, { agent, userId, role, tenantId });
    }
  };
}

/** A handoff to the chat builder, not a cache for other loads or reconstructed requests. */
export function takeAuthorizedPrimaryAgent(
  req: PrimaryAgentRequest,
  id: string,
): Agent | undefined {
  const approval = approvals.get(req);
  if (!approval) {
    return;
  }
  approvals.delete(req);
  const { agent, userId, role, tenantId } = approval;
  const userTenant = req.user?.tenantId;
  if (
    !req.resumeReplayed &&
    agent.id === id &&
    userId === req.user?.id &&
    role === req.user?.role &&
    tenantId === getTenantId() &&
    tenantId === (req.tenantId ?? userTenant ?? undefined) &&
    (userTenant == null || userTenant === tenantId)
  ) {
    return agent;
  }
}
