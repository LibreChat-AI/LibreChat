import type { Admission, Source, SourceDeps } from '../provider';
import type { GitHubSettings } from './settings';
import { gitHubWatching } from './watch';
import { gitHubAccess } from './access';
import { gitHubSetup } from './setup';
import { createApp } from './app';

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
    redelivery: {
      deliveries: (cursor) => app.deliveries(cursor),
      redeliver: (id) => app.redeliver(id),
    },
    // An install is bound with the app's OAuth client, so without one nothing can be set up.
    ...(client && { setup: gitHubSetup(app, { host, client }) }),
  };
}
