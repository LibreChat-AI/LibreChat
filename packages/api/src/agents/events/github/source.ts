import type { Admission, ReplyFailure, Replying, Source, SourceDeps } from '../provider';
import type { GitHubSettings } from './settings';
import type { App } from './app';
import { ProviderError } from '../provider';
import { gitHubWatching } from './watch';
import { gitHubAccess } from './access';
import { parseItemKey } from '../item';
import { gitHubSetup } from './setup';
import { createApp } from './app';
import { bounded } from '../post';

/**
 * Posts a run's answer as a comment on the pull request its event was about, under the review
 * comment's thread when the event was one. A failed run is not posted: a pull request does not
 * wait on an answer. A comment cannot be named by the caller, so the caller's claim is what
 * posts it once.
 */
function gitHubReplying(app: Pick<App, 'comment'>): Replying {
  return {
    async post(installation, target, body, _key, kind) {
      const pull = parseItemKey(target.item);
      const thread = target.thread != null ? Number(target.thread) : undefined;
      if (pull == null || kind !== 'answer') return { ok: false, code: 'invalid' };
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
 * GitHub as a deployment with these settings can ask it: one app client, so its tokens are
 * reused, and one set of access answers. Every tenant shares the app, so one webhook secret
 * checks every delivery and the verified body names the install.
 */
export function openGitHub(settings: GitHubSettings, deps: SourceDeps): Source {
  const app = createApp(settings.app, { fetch: deps.fetch, ...(deps.now && { now: deps.now }) });
  const check = gitHubAccess(app, {
    ttlMs: settings.accessTtlMs,
    ...(deps.now && { now: deps.now }),
  });
  const admission: Admission = { secrets: [settings.secret] };
  const { host, client } = settings.app;
  /** The app's numeric id, which its own comments name; asked once where the config holds the client id. */
  let own: Promise<string | null> | undefined;
  const appId = (): Promise<string | null> => {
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
  return {
    admit: () => admission,
    async install(installation) {
      const answer = await app.installation(Number(installation));
      if (answer.ok) {
        return answer.value.suspended ? 'suspended' : 'active';
      }
      if (answer.error.code !== 'missing') {
        throw new Error(`The installation lookup was refused: ${answer.error.code}`);
      }
      return 'removed';
    },
    actors: check,
    watch: gitHubWatching(app),
    reply: gitHubReplying(app),
    /**
     * A comment the deployment's own app posted, such as an agent's reply, which would
     * otherwise wake an agent that lets bots in, and that agent would answer itself. Only an
     * app's comment needs the app's id; a person's is never the deployment's own.
     */
    async own(_installation, occurrence) {
      if (occurrence.author == null || !occurrence.author.startsWith('app:')) return false;
      const id = await appId();
      // An app's event the deployment cannot tell from its own fails, to be delivered again
      // once the app's id is known: run now, it could be an agent's reply answering itself.
      if (id == null) throw new ProviderError("The app's own id could not be read", 'upstream');
      return occurrence.author === `app:${id}`;
    },
    redelivery: {
      deliveries: (cursor) => app.deliveries(cursor),
      redeliver: (id) => app.redeliver(id),
    },
    // An install is bound with the app's OAuth client, so without one nothing can be set up.
    ...(client && { setup: gitHubSetup(app, { host, client }) }),
  };
}
