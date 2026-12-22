declare global {
  /** Whether the dev server was started with `--live`. */
  const __LIVE__: boolean;
}

/** The path the dev server forwards to a running LibreChat when it was started with `--live`. */
const PATH = '/live';

/** Well inside the life of an access token, which is 15 minutes unless the server sets it. */
const LIFE_MS = 5 * 60_000;

let held: { token: Promise<string>; until: number } | undefined;

/**
 * A token for the LibreChat session this browser already has. The dev server sets its own when it
 * was given one, and that one replaces this.
 */
async function read(): Promise<string> {
  const response = await fetch(`${PATH}/api/auth/refresh`, { method: 'POST' });
  const body = await response.json().catch(() => undefined);
  return body?.token ?? '';
}

/** One token for every request until it is due; a session that gave none is asked again. */
async function current(): Promise<string> {
  if (!held || Date.now() > held.until) held = { token: read(), until: Date.now() + LIFE_MS };
  const asked = held;
  const token = await asked.token.catch(() => '');
  if (!token && held === asked) held = undefined;
  return token;
}

export const live = {
  baseUrl: `${location.origin}${PATH}`,
  headers: async (): Promise<Record<string, string>> => ({
    Authorization: `Bearer ${await current()}`,
  }),
};
