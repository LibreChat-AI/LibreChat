import type { SetupBridge } from './bridge';
import type { SetupPlane } from './policy';

const READY_TTL_MS = 300_000;
const UNREADY_TTL_MS = 30_000;
const PATIENCE_MS = 1_000;

export interface ReadinessDependencies {
  bridge: Pick<SetupBridge, 'capabilities'>;
  readSecret: (name: string) => string | undefined;
}

/** The server a control plane proves to be, or undefined while it cannot finish a browser setup. */
export async function readPlaneServer(
  plane: SetupPlane,
  { bridge, readSecret }: ReadinessDependencies,
): Promise<string | undefined> {
  const secret = plane.pairing && readSecret(plane.pairing.tokenEnv)?.trim();
  const baseURL = plane.baseURL.replace(/\/+$/, '');
  if (!secret || new URL(baseURL).protocol !== 'https:') return undefined;
  try {
    return await bridge.capabilities(baseURL, secret);
  } catch {
    return undefined;
  }
}

/**
 * Whether any of these control planes can finish a setup. Settings asks every few seconds, so an
 * answer is kept, and a Code API that does not answer never holds up the page.
 */
export function createSetupReadiness(
  deps: ReadinessDependencies,
): (planes: SetupPlane[]) => Promise<boolean> {
  const known = new Map<string, { until: number; ready: Promise<boolean> }>();

  function check(plane: SetupPlane): Promise<boolean> {
    const key = `${plane.baseURL} ${plane.pairing?.tokenEnv}`;
    const entry = known.get(key);
    if (entry != null && Date.now() < entry.until) return entry.ready;
    const ready = readPlaneServer(plane, deps).then((server) => {
      const ttl = server == null ? UNREADY_TTL_MS : READY_TTL_MS;
      known.set(key, { until: Date.now() + ttl, ready });
      return server != null;
    });
    known.set(key, { until: Infinity, ready });
    return ready;
  }

  return async (planes) => {
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<boolean>((resolve) => {
      timer = setTimeout(resolve, PATIENCE_MS, false);
    });
    const ready = Promise.all(planes.map(check)).then((answers) => answers.includes(true));
    try {
      return await Promise.race([ready, patience]);
    } finally {
      clearTimeout(timer);
    }
  };
}
