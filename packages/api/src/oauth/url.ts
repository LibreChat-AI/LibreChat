/** Join the public API domain and callback path without a duplicate slash. */
export function getOAuthCallbackUrl(baseUrl: string, callbackPath: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${callbackPath}`;
}

/**
 * Resolve a sign-in callback URL against `server`, falling back to `defaultPath` when
 * `callback` is unset or blank and passing full http(s) URLs through as configured.
 */
export function resolveOAuthCallbackUrl(
  server: string | undefined,
  callback: string | undefined,
  defaultPath: string,
): string {
  const target = callback?.trim() || defaultPath;
  if (/^https?:\/\//i.test(target)) {
    return target;
  }
  const path = target.startsWith('/') ? target : `/${target}`;
  const origin = server?.trim();
  return origin ? getOAuthCallbackUrl(origin, path) : path;
}

export type RequestOriginSource = {
  protocol?: string;
  host?: string;
  get?: (name: string) => string | undefined;
};

function requestQuery(requestUrl?: string): string {
  if (!requestUrl) {
    return '';
  }
  const hashStart = requestUrl.indexOf('#');
  const withoutHash = hashStart === -1 ? requestUrl : requestUrl.slice(0, hashStart);
  const queryStart = withoutHash.indexOf('?');
  return queryStart === -1 ? '' : withoutHash.slice(queryStart);
}

function requestOrigin(request?: RequestOriginSource): string | undefined {
  const protocol = request?.protocol?.trim();
  const host = (request?.host ?? request?.get?.('host'))?.trim();
  if (!protocol || !host) {
    return undefined;
  }
  return `${protocol}://${host}`;
}

/**
 * Build the current callback request URL using the strategy's configured `callbackUrl`
 * (origin and path) and the incoming request's query string.
 */
export function resolveOAuthRequestUrl(
  callbackUrl: string | undefined,
  requestUrl: string | undefined,
  request?: RequestOriginSource,
): URL {
  const configured = callbackUrl?.trim();
  const fallback = requestOrigin(request);
  let base: string;
  if (configured && /^https?:\/\//i.test(configured)) {
    base = configured;
  } else if (fallback) {
    let path = requestUrl || '/';
    if (configured) {
      path = configured.startsWith('/') ? configured : `/${configured}`;
    }
    base = getOAuthCallbackUrl(fallback, path);
  } else {
    base = configured || requestUrl || '';
  }
  const url = new URL(base);
  url.search = requestQuery(requestUrl);
  url.hash = '';
  return url;
}
