import type { PullRequestUserToken } from '~/pulls/handler';
import type { PullRequestSettings } from '~/pulls/settings';
import type { IntegrationService } from './service';
import { pullRequestIntegration } from '~/pulls/settings';
import { RefreshNeeded } from '~/pulls/oauth';

/**
 * The user's token for pull request lookups: their default `pulls` GitHub account when the
 * deployment signs users in to GitHub on the same host, else the pull request sign-in grant
 * (`fallback`), so accounts connected before integrations keep working unchanged. An account
 * that is busy refreshing is an outage (thrown); one that needs reconnecting falls back.
 */
export function createIntegrationPullRequestToken(deps: {
  service: Pick<IntegrationService, 'tokenFor' | 'reject'> | null;
  env: Readonly<Record<string, string | undefined>>;
  fallback?: PullRequestUserToken;
}): PullRequestUserToken {
  const { service, env, fallback } = deps;
  const read = async (
    userId: string,
    settings: PullRequestSettings,
    preview?: boolean,
  ): Promise<string | null> => {
    const gh = service && pullRequestIntegration(settings, env);
    if (gh != null && service != null) {
      const result = await service.tokenFor(userId, 'pulls', gh, preview);
      if (result.ok) return result.token;
      if (result.error.code === 'pending') {
        if (preview) throw new RefreshNeeded();
        throw new Error('The GitHub account is being refreshed');
      }
    }
    return fallback == null ? null : fallback(userId, settings, preview);
  };
  return Object.assign(read, {
    reject: async (userId: string, settings: PullRequestSettings, token: string) => {
      const gh = service && pullRequestIntegration(settings, env);
      if (gh != null && service != null) {
        const result = await service.tokenFor(userId, 'pulls', gh);
        if (result.ok && result.token === token) {
          await service.reject(userId, result.account.id, gh, token);
          return;
        }
      }
      await fallback?.reject?.(userId, settings, token);
    },
  });
}
