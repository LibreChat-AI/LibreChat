import jwt from 'jsonwebtoken';
import { createHmac } from 'node:crypto';

/** The shortest signing key a deployment with a separate run process may use, in characters. */
export const AGENT_SIGNING_KEY_MIN_LENGTH = 32;

type Env = Readonly<Record<string, string | undefined>>;

/** What a run signs. Each has a key of its own, so that one cannot pass as another. */
export type AgentSigningUse = 'action-sign-in' | 'mcp-app-binding' | 'session-cursor';

/**
 * The keys for what a run signs and the web process checks later: the first one signs, all of them
 * are accepted. Derived from `AGENT_SIGNING_KEY`, which keeps these apart from user sessions; what
 * `JWT_SECRET` signed before it was set stays valid. Blank counts as unset, and then `JWT_SECRET`
 * does both, as it is.
 */
export function agentSigningKeys(env: Env, use: AgentSigningUse): string[] {
  const { AGENT_SIGNING_KEY: own, JWT_SECRET: login } = env;
  const keys: string[] = [];
  if (own?.trim()) {
    keys.push(createHmac('sha256', own).update(`librechat:agent-signing:${use}:v1`).digest('hex'));
  }
  if (login?.trim()) keys.push(login);
  return keys;
}

const STATE_AUDIENCE = 'librechat-action-sign-in';

/** What an action's sign-in link carries to its callback. */
export interface ActionSignInState {
  nonce: string;
  user: string;
  action_id: string;
}

export function signActionSignInState(state: ActionSignInState, env: Env): string {
  const [key] = agentSigningKeys(env, 'action-sign-in');
  if (!key) throw new Error('AGENT_SIGNING_KEY or JWT_SECRET is required to sign in to an action');
  const audience = key === env.JWT_SECRET ? {} : { audience: STATE_AUDIENCE };
  return jwt.sign(state, key, { expiresIn: '10m', ...audience });
}

/** The state a callback returned with. Throws for one that no accepted key signed, or a late one. */
export function readActionSignInState(state: string, env: Env): string | jwt.JwtPayload {
  let failure: unknown = new Error('No key to check the state with');
  for (const key of agentSigningKeys(env, 'action-sign-in')) {
    try {
      /** What `JWT_SECRET` signs names no audience. */
      return key === env.JWT_SECRET
        ? jwt.verify(state, key)
        : jwt.verify(state, key, { audience: STATE_AUDIENCE });
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}
