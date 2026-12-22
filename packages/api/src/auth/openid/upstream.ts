import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';

/**
 * Where a request keeps the source of its user's OpenID tokens when no browser session holds
 * them. A registered symbol, as for a turn's origin: no JSON body can name it, and it survives
 * `{ ...req }` and `Object.create(req)`, which is how code here copies a request.
 */
const UPSTREAM: unique symbol = Symbol.for('librechat.openid.upstream');

interface UpstreamSource {
  readonly userId: string;
  readonly provide: UpstreamTokenProvider;
}

interface UpstreamCarrier {
  readonly [UPSTREAM]?: UpstreamSource;
}

/** Gives a run that acts for an absent user that user's own renewable tokens. */
export function bindUpstreamTokens(
  req: object,
  userId: string,
  provide: UpstreamTokenProvider,
): void {
  Object.assign(req, { [UPSTREAM]: Object.freeze({ userId, provide }) });
}

/** The source bound to this request, and only for the user it was bound for. */
export function readUpstreamTokens(
  req: UpstreamCarrier | object | null | undefined,
  user: { id?: string; _id?: unknown } | null | undefined,
): UpstreamTokenProvider | undefined {
  const source: UpstreamSource | undefined =
    req != null && UPSTREAM in req ? req[UPSTREAM] : undefined;
  if (!source || !user) return undefined;
  return String(user._id ?? user.id) === source.userId ? source.provide : undefined;
}
