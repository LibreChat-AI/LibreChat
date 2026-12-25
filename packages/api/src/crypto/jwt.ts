import jwt from 'jsonwebtoken';
import { createHmac } from 'node:crypto';
import { isTriggered, readTurnKind } from '../agents/chat/origin';
import { getRunSecrets } from '../agents/host/context';

export const AGENT_TRIGGER_SCOPE = 'agent_trigger';

type AgentTriggerRequest = {
  headers?: Record<string, string | string[] | undefined>;
};

/**
 * Generate a short-lived JWT token.
 * @param {String} userId - The ID of the user.
 * @param {String} [expireIn='5m'] - The expiration time for the token.
 * @returns {String} - The generated JWT token.
 */
export const generateShortLivedToken = (userId: string, expireIn: string = '5m'): string => {
  return jwt.sign({ id: userId }, process.env.JWT_SECRET!, {
    expiresIn: expireIn,
    algorithm: 'HS256',
  });
};

/**
 * Signs one request to the RAG API. `entities` names the `entity_id` that request sends, so the
 * RAG API can refuse any other; it is empty when the request stays in the user's own scope.
 * `RAG_JWT_SECRET` keeps these tokens apart from user sessions. Blank counts as unset.
 */
export const signRagToken = (userId: string, entityId?: string): string => {
  const secret = process.env.RAG_JWT_SECRET;
  return jwt.sign(
    { id: userId, entities: entityId ? [entityId] : [] },
    secret?.trim() ? secret : process.env.JWT_SECRET!,
    { expiresIn: '5m', algorithm: 'HS256' },
  );
};

/** Signs a person in to the RAG API, which may take a question to the web process. */
export type RagTokenSigner = (userId: string, entityId?: string) => string | Promise<string>;

/** `signRagToken`, by the web process where a run executes elsewhere: that one has no secret. */
export const generateRagToken = async (userId: string, entityId?: string): Promise<string> => {
  const secrets = getRunSecrets();
  return secrets ? secrets.search(entityId) : signRagToken(userId, entityId);
};

/** Mint the server-only identity used by durable agent trigger admission. */
export const generateAgentTriggerToken = (userId: string, expireIn: string = '60s'): string => {
  return jwt.sign({ id: userId, scope: AGENT_TRIGGER_SCOPE }, process.env.JWT_SECRET!, {
    expiresIn: expireIn,
    algorithm: 'HS256',
  });
};

/** Verify the signed trigger scope together with its explicit transport marker. */
export const isAgentTriggerRequest = (req?: AgentTriggerRequest): boolean => {
  if (req?.headers?.['x-lc-agent-trigger'] !== '1') {
    return false;
  }
  const auth = req.headers.authorization;
  const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
  if (token == null) {
    return false;
  }
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET!, { algorithms: ['HS256'] });
    return typeof payload === 'object' && payload.scope === AGENT_TRIGGER_SCOPE;
  } catch {
    return false;
  }
};

/** Whether the server's own trigger sent it: by its origin once that is known, else by its token. */
export const isTriggerTurn = (req?: AgentTriggerRequest): boolean =>
  readTurnKind(req) === undefined ? isAgentTriggerRequest(req) : isTriggered(req);

/** Skip the shared loopback IP bucket while retaining per-user and concurrency limits. */
export const exemptAgentTriggerFromIpLimiter: typeof isTriggerTurn = isTriggerTurn;

export const FIXED_SCHEDULE_SCOPE = 'fixed_schedule_v1';
export const FIXED_SCHEDULE_DISPATCH_PATH = '/api/agents/chat/fixed/dispatch';

function fixedScheduleKey(secret: string): string {
  return createHmac('sha256', secret).update('librechat:fixed-schedule-dispatch:v1').digest('hex');
}

export function selectTriggerJwtKey(
  req: AgentTriggerRequest & { method?: string; originalUrl?: string; url?: string },
  secret: string | undefined,
): string | undefined {
  return secret && allowsTriggerBearer(FIXED_SCHEDULE_SCOPE, req)
    ? fixedScheduleKey(secret)
    : secret;
}

/** A fixed bearer is restricted to one body and cannot authorize a legacy chat POST. */
export function generateFixedScheduleToken(
  principal: { userId: string; tenantId?: string },
  digest: string,
  expiresIn = '60s',
): string {
  return jwt.sign(
    {
      id: principal.userId,
      tenantId: principal.tenantId ?? null,
      scope: FIXED_SCHEDULE_SCOPE,
      digest,
    },
    fixedScheduleKey(process.env.JWT_SECRET!),
    { expiresIn, algorithm: 'HS256' },
  );
}

export function verifyFixedScheduleToken(
  req: AgentTriggerRequest,
  principal: { id: string; tenantId?: string },
  digest: string,
): boolean {
  if (req.headers?.['x-lc-agent-trigger'] !== '1') return false;
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
  try {
    const payload = jwt.verify(auth.slice(7), fixedScheduleKey(process.env.JWT_SECRET!), {
      algorithms: ['HS256'],
    });
    return (
      typeof payload === 'object' &&
      payload.scope === FIXED_SCHEDULE_SCOPE &&
      payload.id === principal.id &&
      payload.tenantId === (principal.tenantId ?? null) &&
      payload.digest === digest
    );
  } catch {
    return false;
  }
}

/** Trigger bearers have disjoint route allowlists. */
export function allowsTriggerBearer(
  scope: unknown,
  req: AgentTriggerRequest & { method?: string; originalUrl?: string; url?: string },
): boolean {
  if (scope !== AGENT_TRIGGER_SCOPE && scope !== FIXED_SCHEDULE_SCOPE) return true;
  if (req.method !== 'POST' || req.headers?.['x-lc-agent-trigger'] !== '1') return false;
  try {
    const path = new URL(req.originalUrl ?? req.url ?? '', 'http://localhost').pathname.replace(
      /\/$/,
      '',
    );
    return scope === FIXED_SCHEDULE_SCOPE
      ? path.endsWith(FIXED_SCHEDULE_DISPATCH_PATH)
      : ['/api/agents/chat/agents', '/api/agents/chat/steer/deliver'].some((suffix) =>
          path.endsWith(suffix),
        );
  } catch {
    return false;
  }
}
