import { logger } from '@librechat/data-schemas';
import type { FlowState } from '~/flow/types';
import { PENDING_STALE_MS, isFlowCancelled } from '~/flow/manager';

export interface MCPOAuthFlowStatus {
  hasActiveFlow: boolean;
  hasFailedFlow: boolean;
}

type StoredFlow = Pick<
  FlowState,
  'status' | 'createdAt' | 'error' | 'cancel' | 'callbackClaimed'
> & { ttl?: number };

const idle: MCPOAuthFlowStatus = { hasActiveFlow: false, hasFailedFlow: false };

/** What a server's stored sign-in attempt says about its connection. */
export function getMCPOAuthFlowStatus(
  flow: StoredFlow | null | undefined,
  { flowId, serverName }: { flowId: string; serverName: string },
): MCPOAuthFlowStatus {
  if (!flow || isFlowCancelled(flow)) {
    return idle;
  }

  const flowAge = Date.now() - flow.createdAt;
  /** Active only within the handling window, not the whole retention TTL: the initiate and
   *  callback paths reject an older attempt, and "connecting" would hide the connect button. */
  const flowTTL = flow.ttl || PENDING_STALE_MS;

  if (flow.status === 'FAILED' || (flow.status === 'PENDING' && flowAge > flowTTL)) {
    if (/abort|cancel/i.test(flow.error ?? '')) {
      logger.debug(`[MCP Connection Status] Found cancelled OAuth flow for ${serverName}`, {
        flowId,
        status: flow.status,
        error: flow.error,
      });
      return idle;
    }
    logger.debug(`[MCP Connection Status] Found failed OAuth flow for ${serverName}`, {
      flowId,
      status: flow.status,
      flowAge,
      flowTTL,
      timedOut: flowAge > flowTTL,
      error: flow.error,
    });
    return { hasActiveFlow: false, hasFailedFlow: true };
  }

  if (flow.status === 'PENDING') {
    logger.debug(`[MCP Connection Status] Found active OAuth flow for ${serverName}`, {
      flowId,
      flowAge,
      flowTTL,
    });
    return { hasActiveFlow: true, hasFailedFlow: false };
  }

  return idle;
}
