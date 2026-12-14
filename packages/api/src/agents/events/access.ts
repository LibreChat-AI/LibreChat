import type { Actors, Answer } from './provider';

export interface AccessOptions {
  /** How long a `write` or `none` the provider gave is reused; 0 asks for every event. */
  ttlMs: number;
  /** Most answers held at once; the oldest is dropped first. Default 10,000. */
  capacity?: number;
  /**
   * What makes two questions the same one, for a provider that compares names its own way,
   * such as without case. By default a question is the same only when its three parts are.
   */
  key?: (installation: number | string, scope: string, actor: string) => string;
  now?: () => number;
}

/** Asks whether `actor` may write to `scope` through the provider's installation. */
export type AccessCheck = Actors;

/**
 * One question put to a provider: `true` when the actor may write, `false` when it may not,
 * and `null` when the provider gave no answer, such as when it refused the install, limited
 * the deployment or was down. An outage is the asker's to catch and answer `null`; anything
 * it lets through is a defect and is thrown.
 */
export type Ask = (
  installation: number | string,
  scope: string,
  actor: string,
) => Promise<boolean | null>;

const CAPACITY = 10_000;

/**
 * A provider's write-access answers for routing, reused for a short while. Only what the
 * provider said about the actor is reused: that it may write, or that it may not. Everything
 * else is asked again on the next event, so a passing outage cannot keep an actor out, and
 * nothing learned during one is remembered. Questions about the same actor asked at once share
 * one request.
 */
export function createAccessCheck(ask: Ask, options: AccessOptions): AccessCheck {
  const now = options.now ?? Date.now;
  const capacity = options.capacity ?? CAPACITY;
  const keyOf =
    options.key ?? ((installation, scope, actor) => `${installation}\n${scope}\n${actor}`);
  const held = new Map<string, { answer: Answer; until: number }>();
  const asking = new Map<string, Promise<Answer>>();

  const keep = (key: string, answer: Answer): void => {
    if (options.ttlMs <= 0) return;
    held.delete(key);
    if (held.size >= capacity) {
      const oldest = held.keys().next();
      if (!oldest.done) held.delete(oldest.value);
    }
    held.set(key, { answer, until: now() + options.ttlMs });
  };

  const put = async (
    key: string,
    installation: number | string,
    scope: string,
    actor: string,
  ): Promise<Answer> => {
    const said = await ask(installation, scope, actor);
    if (said == null) return 'unknown';
    const answer: Answer = said ? 'write' : 'none';
    keep(key, answer);
    return answer;
  };

  return (installation, scope, actor) => {
    const key = keyOf(installation, scope, actor);
    const hit = held.get(key);
    if (hit != null && hit.until > now()) return Promise.resolve(hit.answer);
    if (hit != null) held.delete(key);
    const pending = asking.get(key);
    if (pending != null) return pending;
    const question = put(key, installation, scope, actor).finally(() => asking.delete(key));
    asking.set(key, question);
    return question;
  };
}
