/**
 * Address of the page of one version, for people who have no card of it in front of them. It grants
 * nothing: the page asks for the sign-in and checks the access. Nothing without a usable address of
 * LibreChat, because a wrong one would be passed on.
 */
export function artifactUrl(
  appUrl: string | undefined,
  artifactId: string,
  version: number,
): string | undefined {
  if (!appUrl || !URL.canParse(appUrl)) {
    return undefined;
  }
  const { protocol, origin, pathname } = new URL(appUrl);
  if (protocol !== 'https:' && protocol !== 'http:') {
    return undefined;
  }
  return `${origin}${pathname.replace(/\/+$/, '')}/a/${encodeURIComponent(artifactId)}?v=${version}`;
}
