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

/** Build the current callback request URL against `server` without duplicate slashes. */
export function resolveOAuthRequestUrl(server: string | undefined, requestPath: string): URL {
  const origin = server?.trim();
  return new URL(origin ? getOAuthCallbackUrl(origin, requestPath) : requestPath);
}
