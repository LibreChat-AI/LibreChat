import { logger } from '@librechat/data-schemas';
import type { HeldCredentials, InstallState } from '@librechat/data-schemas';
import type { Admission, Credentials, Renewal, Source, SourceDeps } from '../provider';
import type { LinearSettings } from './settings';
import type { LinearApp, Tokens } from './app';
import { createLinearApp, LinearError } from './app';
import { createAccessCheck } from '../access';
import { ProviderError } from '../provider';

/** How long Linear's answer on whether someone is a full member is reused: 5 minutes. */
export const MEMBER_TTL_MS = 300_000;
/** How long the app's own user in a workspace is remembered; it changes only on reinstall. */
const USER_TTL_MS = 300_000;
/** Most installs one renewal pass refreshes; the rest wait for the next pass. */
const BATCH = 50;

/**
 * Linear as a deployment with these settings can ask it. One application serves every tenant,
 * so one signing secret checks every delivery and the verified body names the workspace. The
 * deployment's tolerance for the signed time is applied by the provider's `open`.
 *
 * What is asked in a workspace's name (whether someone is a full member, whether the install
 * still holds, renewing its tokens) needs the application's OAuth client and the workspace's
 * stored tokens. Without them, a subscription that lets in only people who may write starts
 * nothing, and an install change is answered as an outage.
 */
export function openLinear(settings: LinearSettings, deps: SourceDeps): Source {
  const admission: Admission = { secrets: [settings.secret] };
  const store = deps.credentials;
  const client = settings.client;
  if (store == null || client == null) {
    return { admit: () => admission };
  }
  const now = deps.now ?? Date.now;
  const held = (workspace: string) =>
    store.credentials({ provider: 'linear', installation: workspace });
  const tokens: Tokens = { get: async (workspace) => (await held(workspace))?.access ?? null };
  const app = createLinearApp(
    {
      id: client.id,
      secret: client.secret,
      timeoutMs: settings.timeoutMs,
      capacity: settings.paused,
    },
    { fetch: deps.fetch, tokens, ...(deps.now && { now: deps.now }) },
  );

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
    { ttlMs: MEMBER_TTL_MS, now },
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
    install: (workspace) => installState(app, held, workspace, now),
    actors,
    async own(workspace, occurrence) {
      const user = await appUser(workspace);
      const ids = [user, client.id.toLowerCase()].filter((id): id is string => id != null);
      const actor =
        typeof occurrence.actor?.id === 'string' ? occurrence.actor.id.toLowerCase() : '';
      return ids.includes(actor) || (user != null && occurrence.author === user);
    },
    renew: renewing(app, store, now),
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
 * Refreshes the tokens of the workspaces whose access token lapses before the time asked about.
 * A refresh token works once, so a pass already under way in this process is joined rather
 * than started again, and a renewal is saved only while the stored refresh token is still the
 * one spent. A refusal or an outage puts that workspace off until the time the pass looked
 * ahead to, so one that keeps failing does not take a place in every pass and the others
 * further down the list are still reached. Only counts and codes are logged.
 */
function renewing(app: LinearApp, store: Credentials, now: () => number) {
  let running: Promise<Renewal> | undefined;

  async function one(id: string): Promise<boolean> {
    const before = await store.credentials({ id });
    if (before == null) return false;
    let reply: Awaited<ReturnType<LinearApp['refresh']>>;
    try {
      reply = await app.refresh(before.refresh);
    } catch (error) {
      if (error instanceof LinearError) {
        logger.warn(`[events] a Linear token renewal failed: ${error.code}`);
        return false;
      }
      throw error;
    }
    if (!reply.ok) {
      logger.warn(`[events] a Linear token renewal was refused: ${reply.error.code}`);
      return false;
    }
    const next: HeldCredentials = {
      ...reply.value,
      expiresAt: new Date(reply.value.expiresAt),
      ...(before.user != null && { user: before.user }),
    };
    const saved = await store.renew(id, before.refresh, next);
    return saved.ok;
  }

  async function pass(before: Date): Promise<Renewal> {
    const lapsing = await store.lapsing('linear', before, BATCH, new Date(now()));
    const renewal: Renewal = { renewed: 0, failed: 0 };
    for (const { id } of lapsing) {
      if (await one(id)) {
        renewal.renewed += 1;
        continue;
      }
      renewal.failed += 1;
      await store.defer(id, before);
    }
    return renewal;
  }

  return (before: Date): Promise<Renewal> => {
    running ??= pass(before).finally(() => {
      running = undefined;
    });
    return running;
  };
}
