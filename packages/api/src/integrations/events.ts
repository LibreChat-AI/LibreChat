import { getTenantId, tenantStorage } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { IntegrationEventToken } from '~/agents/events/tokens';
import type { GetAppConfigOptions } from '~/app/service';
import type { IntegrationService } from './service';
import type { GitHubIntegration } from './settings';
import { resolveGitHubIntegration } from './settings';
import { RefreshNeeded } from '~/pulls/oauth';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * GitHub event token connections backed by a user's integration account: the token a new one is
 * checked with, and the token an existing one asks GitHub with, read (and refreshed) from the
 * account each time so it follows the account's own grant.
 */
export function createIntegrationEventTokens(deps: {
  service: Pick<IntegrationService, 'token'>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  env: Env;
}): {
  token: IntegrationEventToken;
  forConnection: (
    connection: Connection,
    host: string,
    preview?: boolean,
  ) => Promise<string | null>;
} {
  /** `integrations` is operator configuration: the base config, read without a database query. */
  async function client(
    tenantId: string | undefined,
    host: string,
    cleanup = false,
  ): Promise<GitHubIntegration | null> {
    const config = await deps.getAppConfig({
      baseOnly: true,
      skipRuntimeAugmentation: true,
      ...(tenantId != null ? { tenantId } : {}),
    });
    const gh = resolveGitHubIntegration(config?.integrations, deps.env);
    return gh?.host === host && (cleanup || gh.features.events) ? gh : null;
  }

  const token: IntegrationEventToken = async (user, accountId, host) => {
    const gh = await client(getTenantId() ?? user.tenantId, host);
    if (gh == null) return { ok: false, error: { code: 'unusable' } };
    const result = await deps.service.token(user.id, accountId, gh);
    if (!result.ok || !result.account.features.events) {
      return { ok: false, error: { code: 'unusable' } };
    }
    return { ok: true, token: result.token };
  };

  async function read(
    connection: Connection,
    host: string,
    preview?: boolean,
  ): Promise<string | null> {
    const gh = await client(connection.tenantId, host, connection.removing);
    if (gh == null || connection.integration == null) return null;
    const result = await deps.service.token(
      connection.createdBy,
      connection.integration,
      gh,
      preview,
    );
    if (result.ok) return result.account.features.events ? result.token : null;
    if (result.error.code === 'pending') {
      if (preview) throw new RefreshNeeded();
      throw new Error('The integration account is being refreshed');
    }
    return null;
  }

  return {
    token,
    /** In the connection's own tenant, whichever job asks. */
    forConnection: (connection, host, preview) =>
      connection.tenantId == null
        ? read(connection, host, preview)
        : tenantStorage.run({ tenantId: connection.tenantId }, () =>
            read(connection, host, preview),
          ),
  };
}
