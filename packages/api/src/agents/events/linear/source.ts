import { logger } from '@librechat/data-schemas';
import type { HeldCredentials, InstallState } from '@librechat/data-schemas';
import type {
  Admission,
  Credentials,
  Renewal,
  Renewing,
  ReplyFailure,
  Replying,
  Source,
  SourceDeps,
} from '../provider';
import type { LinearSettings } from './settings';
import type { LinearApp, Tokens } from './app';
import { createLinearApp, LinearError } from './app';
import { createAccessCheck } from '../access';
import { bounded, stableUuid } from '../post';
import { ProviderError } from '../provider';
import { linearSetup } from './setup';

/** An issue or a session by the stored key its events are routed under. */
const ITEM =
  /^linear:(issue|session):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** What a new or prompted session is shown while its run starts. */
export const ACKNOWLEDGED = 'Working on it.';

/**
 * Posts a run's answer back into Linear: as the response in an agent session, which waits on
 * one, or as a comment on an issue. Each post is named by the run, so one sent again after a
 * lost answer is the same post. A session is told of a run that failed with an error activity;
 * an issue is not.
 */
function linearReplying(app: LinearApp, store: Credentials): Replying {
  const refused: Record<string, ReplyFailure> = {
    forbidden: 'forbidden',
    credential: 'credential',
    revoked: 'credential',
    limited: 'limited',
    invalid: 'invalid',
    missing: 'missing',
  };
  return {
    awaits: (target) => ITEM.exec(target.item)?.[1] === 'session',
    async post(binding, target, body, key, kind) {
      const found = ITEM.exec(target.item);
      if (found == null || (found[1] === 'issue' && kind !== 'answer')) {
        return { ok: false, code: 'invalid' };
      }
      try {
        const workspace = {
          id: binding.installation,
          access: async () => (await store.credentials({ binding }))?.access ?? null,
        };
        const posted =
          found[1] === 'session'
            ? await app.say(workspace, {
                session: found[2],
                content: { type: kind === 'answer' ? 'response' : 'error', body: bounded(body) },
                id: stableUuid(key, 'linear:response'),
              })
            : await app.comment(workspace, {
                issue: found[2],
                body: bounded(body),
                id: stableUuid(key, 'linear:comment'),
              });
        return posted.ok
          ? { ok: true }
          : { ok: false, code: refused[posted.error.code] ?? 'unavailable' };
      } catch (error) {
        if (error instanceof LinearError) return { ok: false, code: 'unavailable' };
        throw error;
      }
    },
    /**
     * Linear marks a session unresponsive when nothing is said within seconds of it being
     * raised, which a queued run may not beat. A thought shown until the answer replaces it.
     */
    async acknowledge(workspace, occurrence, key) {
      if (occurrence.item.provider !== 'linear' || !('id' in occurrence.item)) return;
      if (occurrence.item.kind !== 'session') return;
      try {
        await app.say(workspace, {
          session: occurrence.item.id,
          content: { type: 'thought', body: ACKNOWLEDGED },
          ephemeral: true,
          id: stableUuid(key, 'linear:ack'),
        });
      } catch (error) {
        logger.debug('[events] a Linear session could not be acknowledged', {
          code: error instanceof LinearError ? error.code : 'unknown',
        });
      }
    },
  };
}

/** How long the app's own user in a workspace is remembered; it changes only on reinstall. */
const USER_TTL_MS = 300_000;
/**
 * The most a failed renewal's wait doubles, in passes: 2, 4, 8, 16, then 32 passes (8 hours at
 * the default interval). Set by the interval, so a deployment that renews less often waits
 * longer between tries of an install that keeps failing.
 */
const MOST_DOUBLINGS = 5;
/**
 * How long the same refresh token can still recover the tokens a refresh issued when its answer
 * was lost. Linear's OAuth guide (https://linear.app/developers/oauth-2-0-authentication): "If
 * a refresh succeeds but its response is lost, retry with the same refresh token within 30
 * minutes of the original successful refresh to recover the replacement credentials. Retrying
 * does not extend this window."
 */
export const RECOVERY_MS = 30 * 60_000;
/**
 * How soon a renewal whose outcome was lost is tried again, with the same refresh token, by a
 * pass the renewer runs for it whatever the interval: well inside `RECOVERY_MS`, so up to five
 * tries land in the window. No doubling.
 */
export const RECOVERY_RETRY_MS = 5 * 60_000;
/** The waits before one renewal is asked again within the call when its outcome was lost. */
export const AGAIN_MS: readonly number[] = [2_000, 5_000];
/**
 * Installs in a row whose renewal outcome was lost after which a pass asks no more: Linear is
 * likely unreachable, and the installs not yet asked still hold a refresh token nothing spent.
 * Only the first lost renewal of a pass is asked again within the call, so with Linear down a
 * pass takes at most five request timeouts and seven seconds of waits, and at worst (limit + 2)
 * timeouts and seven seconds.
 */
const STALLED = 3;

/**
 * Linear as a deployment with these settings can ask it. One application serves every tenant,
 * so one signing secret checks every delivery and the verified body names the workspace. The
 * deployment's tolerance for the signed time is applied by the provider's `open`.
 *
 * Connecting a workspace (`setup`) needs only the application's OAuth client. What is asked in
 * a workspace's name (whether someone is a full member, whether the install still holds,
 * renewing its tokens) needs the client and the workspace's stored tokens too. Without them, a
 * subscription that lets in only people who may write starts nothing, and an install change is
 * answered as an outage.
 */
export function openLinear(settings: LinearSettings, deps: SourceDeps): Source {
  const admission: Admission = { secrets: [settings.secret] };
  const store = deps.credentials;
  const client = settings.client;
  if (client == null) {
    return { admit: () => admission };
  }
  const now = deps.now ?? Date.now;
  const held = async (workspace: string) =>
    store == null ? null : store.credentials({ provider: 'linear', installation: workspace });
  const tokens: Tokens = { get: async (workspace) => (await held(workspace))?.access ?? null };
  const app = createLinearApp(
    {
      id: client.id,
      secret: client.secret,
      redirect: client.redirect,
      timeoutMs: settings.timeoutMs,
      capacity: settings.paused,
    },
    { fetch: deps.fetch, tokens, ...(deps.now && { now: deps.now }) },
  );
  /** Connecting a workspace needs only the OAuth client; its tokens are saved by the caller. */
  const setup = linearSetup(app, client.redirect);
  if (store == null) {
    return { admit: () => admission, setup };
  }

  /**
   * `write` is a full member: an active account that is neither a guest nor an application's
   * user. A refusal or an outage is `unknown`, so one event is refused and the next asks again.
   */
  const actors = createAccessCheck(
    async (workspace, _scope, user) => {
      try {
        const reply = await app.member(String(workspace), user);
        return reply.ok ? reply.value.member : null;
      } catch (error) {
        if (error instanceof LinearError) return null;
        throw error;
      }
    },
    { ttlMs: settings.accessTtlMs, now },
  );

  const users = new Map<string, { user?: string; until: number }>();
  /** The app's own user in a workspace, from its stored tokens, remembered a while. */
  async function appUser(workspace: string): Promise<string | undefined> {
    const kept = users.get(workspace);
    if (kept != null && kept.until > now()) return kept.user;
    const user = (await held(workspace))?.user?.toLowerCase();
    users.set(workspace, { ...(user != null && { user }), until: now() + USER_TTL_MS });
    return user;
  }

  return {
    admit: () => admission,
    setup,
    install: (workspace) => installState(app, held, workspace, now),
    actors,
    async own(workspace, occurrence) {
      const user = await appUser(workspace);
      const ids = [user, client.id.toLowerCase()].filter((id): id is string => id != null);
      const actor =
        typeof occurrence.actor?.id === 'string' ? occurrence.actor.id.toLowerCase() : '';
      return ids.includes(actor) || (user != null && occurrence.author === user);
    },
    renew: renewing(app, store, now, deps.sleep ?? wait),
    due: () => store.recovering('linear'),
    reply: linearReplying(app, store),
  };
}

/**
 * Whether a workspace still holds the app, asked with its own token: Linear answering for the
 * same workspace is `active`, and Linear rejecting a token that has not lapsed is `removed`, as
 * a revoked app's token is. With no token stored, or one past the time it lapses, there is
 * nothing that can tell a revocation from an expiry, which is an outage: the connection, and
 * the refresh token the renewal job needs, are left as they are until a renewal succeeds.
 */
async function installState(
  app: LinearApp,
  held: (workspace: string) => Promise<HeldCredentials | null>,
  workspace: string,
  now: () => number,
): Promise<InstallState> {
  const stored = await held(workspace);
  if (stored == null) {
    throw new ProviderError('The Linear workspace holds no token to ask with', 'key');
  }
  if (stored.expiresAt.getTime() <= now()) {
    throw new ProviderError('The Linear workspace token has lapsed and awaits renewal', 'key');
  }
  const reply = await app.identify(stored.access);
  if (reply.ok) {
    return reply.value.workspace === workspace ? 'active' : 'removed';
  }
  if (reply.error.code === 'credential' || reply.error.code === 'revoked') {
    return 'removed';
  }
  throw new ProviderError(`The Linear install lookup was refused: ${reply.error.code}`, 'upstream');
}

/**
 * When a renewal that failed for the `failures`-th time in a row may be tried again. The wait
 * starts at two passes and doubles with each failure, so an install that keeps failing skips
 * the next pass and the ones behind it in the list are reached. While the access token has not
 * lapsed, the wait ends no later than one interval before it does, so a pass still tries again
 * before the token lapses; one lapsing within the interval is tried at the very next pass,
 * though not again in a pass at the same moment as this one. Once the token has lapsed, the
 * renewal can still succeed, and the wait only grows.
 */
export function retryTime(
  now: number,
  intervalMs: number,
  failures: number,
  expiresAt: Date,
): Date {
  const wait = intervalMs * 2 ** Math.min(failures, MOST_DOUBLINGS);
  const lapses = expiresAt.getTime();
  if (lapses <= now) {
    return new Date(now + wait);
  }
  return new Date(Math.max(now + 1, Math.min(now + wait, lapses - intervalMs)));
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

/**
 * How one renewal ended: saved, refused by Linear in so many words (or not saved because
 * another renewal saved first), or `lost`: the request may have reached Linear, which may then
 * have replaced the tokens, and no answer said so (no reply, a timeout, a server error, or a
 * reply that does not read).
 */
type Outcome = 'renewed' | 'refused' | 'lost';

/**
 * Refreshes the tokens of the workspaces whose access token lapses before the time asked about.
 * A refresh token works once, so a pass already under way in this process is joined rather
 * than started again, and a renewal is saved only while the stored refresh token is still the
 * one spent. Only counts and codes are logged.
 *
 * A refusal puts the workspace off by `retryTime`. A lost outcome is different: Linear lets the
 * same refresh token recover what a lost refresh issued for `RECOVERY_MS`, so it is asked again
 * within the call after the `AGAIN_MS` waits, then every `RECOVERY_RETRY_MS` while that still
 * lands inside the window counted from the first lost try. Both times are stored, and `due`
 * answers the soonest, so the renewer runs a pass then whichever process leads. Past the window, the token is put off by `retryTime` like a refusal. If Linear had
 * replaced the tokens, it then refuses the token and the workspace has to be connected again;
 * if the request never reached Linear, the token still works.
 */
function renewing(
  app: LinearApp,
  store: Credentials,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
) {
  let running: Promise<Renewal> | undefined;

  async function one(id: string, waits: readonly number[]): Promise<Outcome> {
    const before = await store.credentials({ id });
    if (before == null) return 'refused';
    let reply: Awaited<ReturnType<LinearApp['refresh']>>;
    for (let tried = 0; ; tried += 1) {
      try {
        reply = await app.refresh(before.refresh);
        break;
      } catch (error) {
        if (!(error instanceof LinearError)) throw error;
        if (tried >= waits.length) {
          logger.warn(`[events] a Linear token renewal was lost: ${error.code}`);
          return 'lost';
        }
        await sleep(waits[tried]);
      }
    }
    if (!reply.ok) {
      logger.warn(`[events] a Linear token renewal was refused: ${reply.error.code}`);
      return 'refused';
    }
    const next: HeldCredentials = {
      ...reply.value,
      expiresAt: new Date(reply.value.expiresAt),
      ...(before.user != null && { user: before.user }),
    };
    const saved = await store.renew(id, before.refresh, next);
    return saved.ok ? 'renewed' : 'refused';
  }

  async function pass({ before, intervalMs, limit, leads }: Renewing): Promise<Renewal> {
    const lapsing = await store.lapsing('linear', before, limit, new Date(now()));
    const renewal: Renewal = { renewed: 0, failed: 0 };
    let stalled = 0;
    let retried = false;
    for (const { id, expiresAt, failures, lostAt } of lapsing) {
      if (stalled >= STALLED || !(await leads())) break;
      const sent = now();
      const outcome = await one(id, retried ? [] : AGAIN_MS);
      retried ||= outcome === 'lost';
      if (outcome === 'renewed') {
        renewal.renewed += 1;
        stalled = 0;
        continue;
      }
      renewal.failed += 1;
      stalled = outcome === 'lost' ? stalled + 1 : 0;
      const first = lostAt?.getTime() ?? sent;
      const retry = now() + RECOVERY_RETRY_MS;
      if (outcome === 'lost' && retry < first + RECOVERY_MS) {
        await store.defer(id, new Date(retry), new Date(first));
        continue;
      }
      await store.defer(id, retryTime(now(), intervalMs, failures + 1, expiresAt));
    }
    return renewal;
  }

  return (renewing: Renewing): Promise<Renewal> => {
    running ??= pass(renewing).finally(() => {
      running = undefined;
    });
    return running;
  };
}
