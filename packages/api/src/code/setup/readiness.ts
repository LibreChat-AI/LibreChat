import type { SetupOffer, SetupPlane } from './policy';
import type { SetupBridge } from './bridge';

const UNREADY_TTL_MS = 30_000;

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
  if (!secret) return undefined;
  try {
    if (new URL(baseURL).protocol !== 'https:') return undefined;
    return await bridge.capabilities(baseURL, secret);
  } catch {
    return undefined;
  }
}

type Answer = { ready?: boolean; until: number; asking?: Promise<boolean> };

function anyReady(answers: Array<boolean | Promise<boolean>>): Promise<boolean> {
  return new Promise((resolve) => {
    const asked = answers.map(async (answer) => {
      if (await answer) resolve(true);
    });
    void Promise.all(asked).then(() => resolve(false));
  });
}

/**
 * Whether any of these control planes can finish a setup. Settings asks every few seconds, so an
 * answer is kept, and the old one is used while it is renewed. Only a first answer is waited for.
 */
export function createSetupReadiness(
  deps: ReadinessDependencies,
): (offer: SetupOffer) => Promise<boolean> {
  const known = new Map<string, Answer>();

  function check(plane: SetupPlane, readyCacheMs: number): boolean | Promise<boolean> {
    const key = `${plane.baseURL} ${plane.pairing?.tokenEnv}`;
    const answer: Answer = known.get(key) ?? { until: 0 };
    known.set(key, answer);
    if (answer.asking == null && Date.now() >= answer.until) {
      answer.asking = readPlaneServer(plane, deps).then((server) => {
        const ready = server != null;
        const ttl = ready ? readyCacheMs : Math.min(readyCacheMs, UNREADY_TTL_MS);
        known.set(key, { ready, until: Date.now() + ttl });
        return ready;
      });
    }
    return answer.ready ?? answer.asking ?? false;
  }

  return async ({ planes, config }) => {
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<boolean>((resolve) => {
      timer = setTimeout(resolve, config.readyWaitMs, false);
    });
    try {
      const answers = planes.map((plane) => check(plane, config.readyCacheMs));
      return await Promise.race([anyReady(answers), patience]);
    } finally {
      clearTimeout(timer);
    }
  };
}
