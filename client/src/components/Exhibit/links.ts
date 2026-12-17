import { apiBaseUrl } from 'librechat-data-provider';

/** No version is the newest one, whichever that is when the link is opened. */
export const artifactPath = (artifactId: string, version?: number): string =>
  `/a/${encodeURIComponent(artifactId)}${version === undefined ? '' : `?v=${version}`}`;

/** For use outside of this page, so with the path that LibreChat is served below, if any. */
export const artifactUrl = (artifactId: string, version?: number): string =>
  new URL(`${apiBaseUrl()}${artifactPath(artifactId, version)}`, window.location.origin).href;
