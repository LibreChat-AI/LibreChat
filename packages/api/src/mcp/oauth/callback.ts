import { getTenantId } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import type { FlowStateManager } from '~/flow/manager';
import type { MCPOAuthHandler } from './handler';
import { matchesOAuthCsrf, setOAuthCsrfCookie, validateOAuthSession } from '~/oauth/csrf';

const cookiePath = '/api/mcp';
const binding = (flowId: string, state: string): string => JSON.stringify([flowId, state]);

export function setMCPOAuthCsrfCookie(res: Response, flowId: string, state?: unknown): void {
  setOAuthCsrfCookie(
    res,
    typeof state === 'string' && state ? binding(flowId, state) : flowId,
    cookiePath,
  );
}

export function setMCPOAuthCsrfCookieFromUrl(
  res: Response,
  flowId: string,
  url?: string | null,
): void {
  let state: string | null = null;
  if (url) {
    try {
      state = new URL(url, 'http://localhost').searchParams.get('state');
    } catch {
      // Session binding remains available when the URL carries no callback state.
    }
  }
  setMCPOAuthCsrfCookie(res, flowId, state);
}

type Callback =
  | { status: 'invalid_state' | 'csrf_validation_failed' | 'completed' }
  | {
      status: 'claimed';
      flowId: string;
      metadata: MCPOAuthFlowMetadata;
      attempt: { createdAt: number; state: string };
    };

/** The claim spends the attempt, not the shared cookie slot, which another response may renew. */
export async function claimMCPOAuthCallback(
  req: Request,
  serverName: string,
  state: string,
  manager: FlowStateManager<MCPOAuthTokens | null>,
  handler: Pick<
    typeof MCPOAuthHandler,
    'parseFlowId' | 'resolveCallbackLocator' | 'retireCallbackLocator'
  >,
): Promise<Callback> {
  const locator = await handler.resolveCallbackLocator(state, manager);
  if (!locator) return { status: 'invalid_state' };
  const { flowId, pending } = locator;
  const identity = handler.parseFlowId(flowId);
  if (!identity || identity.serverName !== serverName) {
    return { status: 'invalid_state' };
  }
  const tenant = getTenantId();
  if (tenant && tenant !== identity.tenantId) {
    return { status: 'invalid_state' };
  }
  const flow = await manager.getFlowState(flowId, 'mcp_oauth');
  const metadata = flow?.metadata as MCPOAuthFlowMetadata | undefined;
  if (
    !flow ||
    metadata?.state !== state ||
    metadata.userId !== identity.userId ||
    metadata.serverName !== serverName ||
    metadata.tenantId !== identity.tenantId ||
    flow.status === 'FAILED'
  ) {
    return { status: 'invalid_state' };
  }
  if (
    !matchesOAuthCsrf(req, binding(flowId, state)) &&
    (metadata.csrfAttemptBound || !matchesOAuthCsrf(req, flowId)) &&
    !validateOAuthSession(req, identity.userId)
  ) {
    return { status: 'csrf_validation_failed' };
  }
  if (flow.status === 'COMPLETED') return { status: 'completed' };
  // Spend the legacy locator first. Even an older replica can only read the obsolete field.
  if (!pending || !(await handler.retireCallbackLocator(state, flowId, manager))) {
    return { status: 'invalid_state' };
  }
  const result = await manager.claimCallback(flowId, flow);
  if (result !== 'claimed') {
    return { status: result === 'completed' ? 'completed' : 'invalid_state' };
  }
  return { status: 'claimed', flowId, metadata, attempt: { createdAt: flow.createdAt, state } };
}
