declare global {
  /** Whether the dev server was started with `--live`. */
  const __LIVE__: boolean;
}

/** The path the dev server forwards to a running LibreChat when it was started with `--live`. */
const PATH = '/live';

let token: Promise<string> | undefined;

/**
 * A token for the LibreChat session this browser already has. The dev server sets its own when it
 * was given one, and that one replaces this.
 */
async function read(): Promise<string> {
  const response = await fetch(`${PATH}/api/auth/refresh`, { method: 'POST' });
  const body = await response.json().catch(() => undefined);
  return body?.token ?? '';
}

export const live = {
  baseUrl: `${location.origin}${PATH}`,
  headers: async (): Promise<Record<string, string>> => {
    token ??= read();
    return { Authorization: `Bearer ${await token}` };
  },
};
