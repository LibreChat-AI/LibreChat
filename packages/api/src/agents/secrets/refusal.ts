import { logger } from '@librechat/data-schemas';
import { AGENT_SECRET_LIMITS, AgentCapabilities } from 'librechat-data-provider';
import type { AgentSecretRefusal, TAgentSecretsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { getSafeErrorMetadata } from '~/utils/errors';

/** An identifier of the database, whatever it uses. */
export interface StoredId {
  toString(): string;
}

export interface StoredAgent {
  _id: StoredId;
  id: string;
  name?: string | null;
  tools?: string[];
}

/** The route's own check has run before, and has put the agent it loaded here. */
export type AgentSecretRequestContext = Request &
  Pick<ServerRequest, 'config' | 'user'> & {
    resourceAccess?: { resourceInfo?: StoredAgent };
  };

export type AgentSecretHandler = (
  req: AgentSecretRequestContext,
  res: Response,
) => Promise<Response>;

const REFUSALS: Record<AgentSecretRefusal, { status: number; error: string }> = {
  agent_not_found: { status: 404, error: 'Agent not found' },
  secret_not_found: { status: 404, error: 'This agent has no such secret' },
  secrets_disabled: { status: 403, error: 'Agent secrets are turned off on this server' },
  invalid_request: { status: 400, error: 'The request is not valid' },
  invalid_name: { status: 400, error: 'This name cannot be used' },
  invalid_value: { status: 400, error: 'This value cannot be sent in a header' },
  invalid_hosts: { status: 400, error: 'An allowed host is not valid' },
  invalid_tool: { status: 400, error: 'This tool cannot use a secret there' },
  hosts_needed: { status: 400, error: 'Running code needs at least one allowed host' },
  note_too_long: { status: 400, error: 'The note is too long' },
  name_taken: { status: 409, error: 'This agent has a secret of this name' },
  too_many_secrets: { status: 400, error: 'This agent has too many secrets' },
  values_too_long: { status: 400, error: 'The values for this agent are too long together' },
  value_needed: { status: 409, error: 'Enter the value again to make this change' },
  internal_error: { status: 500, error: 'The request could not be completed' },
};

/** Never holds what was sent. */
export class SecretRefusal extends Error {
  constructor(readonly code: AgentSecretRefusal) {
    super(code);
    this.name = 'SecretRefusal';
  }
}

export const getSecretLimits = ({
  config,
}: Pick<AgentSecretRequestContext, 'config'>): TAgentSecretsConfig =>
  config?.endpoints?.agents?.secrets ?? AGENT_SECRET_LIMITS;

export const allowsSecrets = (config?: Pick<AppConfig, 'endpoints'>): boolean =>
  config?.endpoints?.agents?.capabilities?.includes(AgentCapabilities.secrets) !== false;

export function requireSecrets(req: AgentSecretRequestContext): void {
  if (!allowsSecrets(req.config)) throw new SecretRefusal('secrets_disabled');
}

export function requireStoredAgent(req: AgentSecretRequestContext): StoredAgent {
  const agent = req.resourceAccess?.resourceInfo;
  if (agent == null) throw new SecretRefusal('agent_not_found');
  return agent;
}

export const handleSecrets =
  (work: AgentSecretHandler): AgentSecretHandler =>
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      return await work(req, res);
    } catch (error) {
      const refusal = error instanceof SecretRefusal ? error : new SecretRefusal('internal_error');
      if (refusal !== error) {
        logger.error('[agentSecrets] A request failed', getSafeErrorMetadata(error));
      }
      const { status, error: message } = REFUSALS[refusal.code];
      return res.status(status).json({ error: message, code: refusal.code });
    }
  };
