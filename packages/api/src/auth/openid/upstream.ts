import type { Agent } from 'librechat-data-provider';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import { createOpenIDRefreshOwnershipError } from './errors';

/**
 * Where a request keeps the source of its user's OpenID tokens when no browser session holds
 * them. A registered symbol, as for a turn's origin: no JSON body can name it, and it survives
 * `{ ...req }` and `Object.create(req)`, which is how code here copies a request.
 */
const UPSTREAM: unique symbol = Symbol.for('librechat.openid.upstream');

interface UpstreamSource {
  readonly userId: string;
  readonly provide: UpstreamTokenProvider;
  readonly prepare?: (agent: Agent) => Promise<void>;
}

interface UpstreamCarrier {
  readonly [UPSTREAM]?: UpstreamSource;
}

/** Gives a run that acts for an absent user that user's own renewable tokens. */
export function bindUpstreamTokens(
  req: object,
  userId: string,
  provide: UpstreamTokenProvider,
  prepare?: UpstreamSource['prepare'],
): void {
  Object.assign(req, { [UPSTREAM]: Object.freeze({ userId, provide, prepare }) });
}

/** For a person whose OpenID session has no tokens any more: they have to sign in again. */
export const refuseUpstreamTokens: UpstreamTokenProvider = async () => {
  throw createOpenIDRefreshOwnershipError('OpenID session tokens are no longer available');
};

/** The source bound to this request, and only for the user it was bound for. */
export function readUpstreamSource(
  req: UpstreamCarrier | object | null | undefined,
  user: { id?: string; _id?: unknown } | null | undefined,
): UpstreamSource | undefined {
  const source: UpstreamSource | undefined =
    req != null && UPSTREAM in req ? req[UPSTREAM] : undefined;
  if (!source || !user) return undefined;
  return String(user._id ?? user.id) === source.userId ? source : undefined;
}

export function readUpstreamTokens(
  req: UpstreamCarrier | object | null | undefined,
  user: { id?: string; _id?: unknown } | null | undefined,
): UpstreamTokenProvider | undefined {
  return readUpstreamSource(req, user)?.provide;
}
