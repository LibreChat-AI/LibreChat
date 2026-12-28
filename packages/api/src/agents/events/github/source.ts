import { logger } from '@librechat/data-schemas';
import type {
  Actors,
  Replying,
  Admission,
  Source,
  Watching,
  SourceDeps,
  TokenStore,
  ReplyFailure,
} from '../provider';
import type { GitHubSettings } from './settings';
import type { Occurrence } from '../occurrence';
import type { TokenClient } from './token';
import type { App } from './app';
import { followed, gitHubSeeing, gitHubWatching, parsePullRequest } from './watch';
import { GitHubError, createApp } from './app';
import { createAccessCheck } from '../access';
import { createTokenClient } from './token';
import { ProviderError } from '../provider';
import { gitHubTokenHooks } from './hooks';
import { gitHubAccess } from './access';
import { parseItemKey } from '../item';
import { gitHubSetup } from './setup';
import { bounded } from '../post';

/** A connection id as the store issues it: a token connection is addressed and stored by it. */
export const CONNECTION_ID = /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isToken = (installation: number | string): boolean =>
  CONNECTION_ID.test(String(installation));

/**
 * Posts a run's answer as a comment on the pull request or issue its event was about, under the
 * review comment's thread when the event was one; an issue has no such thread. A failed run is
 * not posted: neither waits on an answer. A comment cannot be named by the caller, so the caller's claim is what
 * posts it once. Only through the deployment's app: a token connection's subscriptions are not
 * offered replies, since a comment in the token's account would read as that person's own.
 */
function gitHubReplying(app: Pick<App, 'comment'>): Replying {
  return {
    async post({ installation }, target, body, _key, kind) {
      const pull = parseItemKey(target.item);
      const thread = target.thread != null ? Number(target.thread) : undefined;
      if (
        pull == null ||
        (pull.kind === 'issue' && thread != null) ||
        kind !== 'answer' ||
        isToken(installation)
      ) {
        return { ok: false, code: 'invalid' };
      }
      try {
        const posted = await app.comment(
          Number(installation),
          { repo: pull.repo, number: pull.number, ...(thread != null && { thread }) },
          bounded(body),
        );
        if (posted.ok) return { ok: true };
        const refused: Record<string, ReplyFailure> = {
          forbidden: 'forbidden',
          missing: 'missing',
          limited: 'limited',
          credential: 'credential',
        };
        return { ok: false, code: refused[posted.error.code] ?? 'unavailable' };
      } catch (error) {
        if (error instanceof ProviderError) return { ok: false, code: 'unavailable' };
        throw error;
      }
    },
  };
}

/**
 * Whether a token connection's webhooks cover a repository: one on the repository itself, or
 * on its owner's organization, that GitHub holds or is about to be made.
 */
function covers(hooks: ReadonlyArray<{ target: string; status: string }>, repo: string): boolean {
  const name = repo.toLowerCase();
  const owner = name.split('/')[0];
  return hooks.some(
    (hook) => hook.status !== 'failed' && (hook.target === name || hook.target === owner),
  );
}

/** Write access asked with a token connection's own token. */
function tokenAccess(client: TokenClient, store: TokenStore, ttlMs: number, deps: SourceDeps) {
  return createAccessCheck(
    async (installation, repo, login) => {
      const held = await store.held(String(installation));
      if (held == null || held.connection.removing === true) return null;
      try {
        const reply = await client.writes(held.token, repo, login);
        return reply.ok ? reply.value : null;
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        logger.warn('[agents:events] GitHub write access could not be checked with a token', {
          code: error.code,
          ...(error.status != null && { status: error.status }),
        });
        return null;
      }
    },
    {
      ttlMs,
      ...(deps.now && { now: deps.now }),
      key: (installation, repo, login) =>
        `${installation}\n${repo.toLowerCase()}\n${login.toLowerCase()}`,
    },
  );
}

/** Following a pull request or an issue through a token connection: its webhooks must cover the repository. */
function tokenWatching(client: TokenClient, store: TokenStore): Watching {
  return {
    async find(installation, reference, kind, preview) {
      const ref = parsePullRequest(reference);
      const held =
        ref == null
          ? null
          : await store.held(
              installation,
              undefined,
              preview ? (hooks) => covers(hooks, ref.repo) : undefined,
            );
      if (
        ref == null ||
        held == null ||
        held.connection.removing === true ||
        !covers(held.hooks, ref.repo)
      ) {
        return { ok: false, error: { code: 'missing' } };
      }
      const found = await client.repository(held.token, ref.repo);
      if (!found.ok) return found;
      return { ok: true, value: followed(found.value, ref.number, kind) };
    },
  };
}

/**
 * GitHub as a deployment with these settings can ask it. The deployment's app, when one is
 * configured: one client, so its tokens are reused, one set of access answers, and one webhook
 * secret for every install, whose verified body names the install. And token connections, when
 * the source is opened with where they are kept: each is addressed by its own id, signs its
 * webhooks with a secret of its own, and is asked about with its own token.
 */
export function openGitHub(settings: GitHubSettings, deps: SourceDeps): Source {
  const app =
    settings.app &&
    createApp(settings.app, { fetch: deps.fetch, ...(deps.now && { now: deps.now }) });
  const check =
    app &&
    gitHubAccess(app, {
      ttlMs: settings.accessTtlMs,
      ...(deps.now && { now: deps.now }),
    });
  const tokens = deps.tokens;
  const store: TokenStore | undefined = tokens && {
    ...tokens,
    held: (id, _host, preview) => tokens.held(id, settings.host, preview),
  };
  const person = createTokenClient(
    { host: settings.host, timeoutMs: settings.timeoutMs, pages: settings.hookPages },
    deps,
  );
  /** Token connections' own tokens are used only where they are kept. */
  const client = store && person;
  const hooks = client && store && gitHubTokenHooks(client, store);
  const byToken = client && store && tokenAccess(client, store, settings.accessTtlMs, deps);
  const tokenWatch = client && store && tokenWatching(client, store);
  const appWatch = app && gitHubWatching(app);
  const admission: Admission | null = settings.secret ? { secrets: [settings.secret] } : null;
  /** The app's numeric id, which its own comments name; asked once where the config holds the client id. */
  let own: Promise<string | null> | undefined;
  const appId = (): Promise<string | null> => {
    if (settings.app == null || app == null) return Promise.resolve(null);
    if (/^[1-9]\d*$/.test(settings.app.id)) return Promise.resolve(settings.app.id);
    own ??= app.about().then(
      (about) => (about.ok && about.value.id != null ? String(about.value.id) : null),
      () => null,
    );
    // A lookup that failed is asked again by the next event.
    void own.then((id) => {
      if (id == null) own = undefined;
    });
    return own;
  };

  const actors: Actors | undefined =
    check || byToken
      ? async (installation, scope, actor) => {
          const asked = isToken(installation) ? byToken : check;
          return asked ? asked(installation, scope, actor) : 'unknown';
        }
      : undefined;
  const watch: Watching | undefined =
    appWatch || tokenWatch
      ? {
          find: (installation, reference, kind, preview) => {
            const found = isToken(installation) ? tokenWatch : appWatch;
            return found
              ? found.find(installation, reference, kind, preview)
              : Promise.resolve({ ok: false, error: { code: 'missing' } });
          },
        }
      : undefined;

  return {
    async admit({ address }) {
      if (address == null) return admission;
      if (!CONNECTION_ID.test(address) || deps.secrets == null) return null;
      const held = await deps.secrets(address);
      if (
        held == null ||
        held.connection.kind !== 'github_token' ||
        held.connection.status !== 'active' ||
        held.connection.removing === true ||
        held.secrets.length === 0
      ) {
        return null;
      }
      return { secrets: held.secrets, connection: held.connection };
    },
    ...(app && {
      async install(installation: string) {
        const answer = await app.installation(Number(installation));
        if (answer.ok) {
          return answer.value.suspended ? 'suspended' : 'active';
        }
        if (answer.error.code !== 'missing') {
          throw new Error(`The installation lookup was refused: ${answer.error.code}`);
        }
        return 'removed';
      },
      redelivery: {
        deliveries: (cursor?: string) => app.deliveries(cursor),
        redeliver: (id: string) => app.redeliver(id),
      },
      reply: gitHubReplying(app),
    }),
    /**
     * A comment the deployment's own app posted, such as an agent's reply, which would
     * otherwise wake an agent that lets bots in, and that agent would answer itself; through a
     * token connection's webhook too, on a repository both hear. Only an app's comment needs the
     * app's id; a person's, the token's own account included, is never the deployment's own,
     * since nothing is posted in a token's name.
     */
    async own(installation: string, occurrence: Occurrence) {
      if (occurrence.author == null || !occurrence.author.startsWith('app:')) return false;
      // Without an app the deployment posts nothing, so no app's comment is its own.
      if (app == null) return false;
      const id = await appId();
      if (id == null) {
        // An app's event the deployment cannot tell from its own fails, to be delivered again
        // once the app's id is known: run now, it could be an agent's reply answering itself.
        // A token connection's webhook is never delivered again, so there it is taken as the
        // deployment's own and dropped: losing another app's comment over answering itself.
        if (isToken(installation)) return true;
        throw new ProviderError("The app's own id could not be read", 'upstream');
      }
      return occurrence.author === `app:${id}`;
    },
    ...(actors && { actors }),
    ...(watch && { watch }),
    see: gitHubSeeing(person, settings.host),
    ...(hooks && { tokens: hooks }),
    // An install is bound with the app's OAuth client, so without one nothing can be set up.
    ...(app &&
      settings.app?.client && {
        setup: gitHubSetup(app, { host: settings.app.host, client: settings.app.client }),
      }),
  };
}
