import { getTenantId, SYSTEM_TENANT_ID } from '@librechat/data-schemas';
import { Constants, isAgentsEndpoint, isEphemeralAgentId } from 'librechat-data-provider';
import type { Agent, TSpecsConfig } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import { resolveModelSpecForEndpoint } from '~/modelSpecs';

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
const loaded = new WeakMap<PrimaryAgentRequest, Approval>();

/** Capture the authority before the ACL lookup; publish only its successful resolution. */
export function beginPrimaryAgentAccess(req: PrimaryAgentRequest): Remember {
  approvals.delete(req);
  loaded.delete(req);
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
  retainForBounded = false,
): Agent | undefined {
  const approval = approvals.get(req);
  if (!approval) {
    return;
  }
  approvals.delete(req);
  if (matchesPrimaryAgent(req, id, approval)) {
    if (retainForBounded) loaded.set(req, approval);
    return approval.agent;
  }
}

/** The private bounded path can use the exact ACL proof consumed by the endpoint loader. */
export function takeBoundedPrimaryAgent(req: PrimaryAgentRequest, id: string): Agent | undefined {
  const approval = loaded.get(req);
  loaded.delete(req);
  if (approval != null && matchesPrimaryAgent(req, id, approval)) return approval.agent;
  return takeAuthorizedPrimaryAgent(req, id);
}

function matchesPrimaryAgent(req: PrimaryAgentRequest, id: string, approval: Approval): boolean {
  const { agent, userId, role, tenantId } = approval;
  const userTenant = req.user?.tenantId;
  return (
    !req.resumeReplayed &&
    agent.id === id &&
    userId === req.user?.id &&
    role === req.user?.role &&
    tenantId === getTenantId() &&
    tenantId === (req.tenantId ?? userTenant ?? undefined) &&
    (userTenant == null || userTenant === tenantId)
  );
}

interface AccessRequest extends Pick<Request, 'body' | 'params' | 'user'> {
  config?: { modelSpecs?: TSpecsConfig };
  resourceAccess?: { resourceInfo?: StoredAgent };
}

interface AccessDependencies {
  checkAdded: (req: AccessRequest, res: Response, next: NextFunction) => Promise<void>;
  resourceMiddleware: (
    id: string,
  ) => (req: AccessRequest, res: Response, next: () => Promise<void>) => Promise<void>;
  logError: (error: unknown) => void;
}

function enforcedAgent(req: AccessRequest, endpoint: string): string | undefined {
  const modelSpecs = req.config?.modelSpecs;
  const spec = req.body?.spec;
  if (!modelSpecs?.enforce || typeof spec !== 'string') {
    return;
  }
  const result = resolveModelSpecForEndpoint({ modelSpecs, spec, endpoint });
  return 'modelSpec' in result ? result.modelSpec.preset.agent_id : undefined;
}

/** Authorize both resources before handing the ACL-resolved primary agent to the builder. */
export function createPrimaryAgentAccess({
  checkAdded,
  resourceMiddleware,
  logError,
}: AccessDependencies) {
  return async (req: AccessRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const remember = beginPrimaryAgentAccess(req);
      const { endpoint, agent_id } = req.body;
      const id = isAgentsEndpoint(endpoint)
        ? (enforcedAgent(req, endpoint) ?? agent_id)
        : Constants.EPHEMERAL_AGENT_ID;
      if (!id) {
        res
          .status(400)
          .json({ error: 'Bad Request', message: 'agent_id is required in request body' });
        return;
      }
      if (isEphemeralAgentId(id)) {
        return checkAdded(req, res, next);
      }
      const aclRequest: AccessRequest = {
        ...req,
        params: { ...req.params, agent_id: id },
        resourceAccess: undefined,
      };
      return resourceMiddleware(id)(aclRequest, res, () => {
        return checkAdded(req, res, () => {
          remember(id, aclRequest.resourceAccess?.resourceInfo);
          next();
        });
      });
    } catch (error) {
      logError(error);
      res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to validate agent access permissions',
      });
    }
  };
}
