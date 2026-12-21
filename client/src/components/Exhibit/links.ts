import { apiBaseUrl } from 'librechat-data-provider';

/** No version is the newest one, whichever that is when the link is opened. */
export const artifactPath = (artifactId: string, version?: number): string =>
  `/a/${encodeURIComponent(artifactId)}${version === undefined ? '' : `?v=${version}`}`;

/** The address of a public link, which opens without an account. */
export const publicUrl = (linkId: string): string =>
  new URL(`${apiBaseUrl()}/share/artifact/${encodeURIComponent(linkId)}`, window.location.origin)
    .href;

/** For use outside of this page, so with the path that LibreChat is served below, if any. */
export const artifactUrl = (artifactId: string, version?: number): string =>
  new URL(`${apiBaseUrl()}${artifactPath(artifactId, version)}`, window.location.origin).href;
