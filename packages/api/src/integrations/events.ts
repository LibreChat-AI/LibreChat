import { setTimeout as delay } from 'node:timers/promises';
import { logger, getTenantId, tenantStorage } from '@librechat/data-schemas';
import { DEFAULT_INTEGRATION_REQUEST_SECONDS } from 'librechat-data-provider';
import type { Connections, IntegrationAccounts, AppConfig } from '@librechat/data-schemas';
import type { Connection, TIntegrationDisconnect } from 'librechat-data-provider';
import type { IntegrationEventToken } from '~/agents/events/tokens';
import type { GetAppConfigOptions } from '~/app/service';
import type { IntegrationService } from './service';
import type { GitHubIntegration } from './settings';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '~/pulls/shared';
import { resolveGitHubIntegration } from './settings';
import { getSafeErrorMetadata } from '~/utils/errors';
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
    if (preview && connection.removing) return null;
    const mode = preview ? 'preview' : undefined;
    const gh = await client(connection.tenantId, host, connection.removing);
    if (gh == null || connection.integration == null) return null;
    const result = await deps.service.token(
      connection.createdBy,
      connection.integration,
      gh,
      connection.removing ? 'cleanup' : mode,
    );
    if (result.ok)
      return connection.removing || result.account.features.events ? result.token : null;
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

/** The account is the durable work record. No queue or retry holds a copy of the grant. */
export function createAccountRemoval(deps: {
  accounts: IntegrationAccounts;
  connections: Pick<Connections, 'withdrawIntegration' | 'withdrawAdded' | 'withdrawnBy'>;
  forget: (connection: Connection) => Promise<void>;
  service: Pick<IntegrationService, 'disconnect' | 'prepareRemoval'>;
  sweep: (ids: string[], erasing: boolean) => Promise<number>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  env: Env;
}) {
  const { accounts } = deps;
  const failed = (error: unknown) =>
    logger.warn('[Integrations] Account removal incomplete', getSafeErrorMetadata(error));

  async function finish(user: string, id: string, erasing = false) {
    const config = await deps
      .getAppConfig({ baseOnly: true, skipRuntimeAugmentation: true })
      .catch(() => deps.getAppConfig({ baseOnly: true, skipRuntimeAugmentation: true }))
      .catch((error: unknown) => {
        failed(error);
        return undefined;
      });
    const github = resolveGitHubIntegration(config?.integrations, deps.env);
    const timeout = (github?.requestSeconds ?? DEFAULT_INTEGRATION_REQUEST_SECONDS) * 1000;
    // Allow two list/delete passes, the late-create grace period and revocation.
    const seconds = config?.endpoints?.agents?.events?.github?.requestTimeoutSeconds;
    const hookTimeout = seconds == null ? DEFAULT_REQUEST_TIMEOUT_MS : seconds * 1000;
    const until = new Date(Date.now() + 4 * timeout + 14 * hookTimeout);
    if (!erasing) {
      const claim = await accounts.claimRemoval(user, id, until);
      if (claim === 'busy') return;
      if (claim === 'check' && !(await deps.service.prepareRemoval(user, id, github, until)))
        return;
    }
    const ids = await deps.connections.withdrawIntegration(user, id);
    let hooksRemoved = false;
    for (let attempt = 0; attempt < (erasing ? 1 : 2); attempt++) {
      if (attempt > 0) await delay(hookTimeout);
      try {
        await deps.sweep(ids, erasing);
        hooksRemoved = true;
        break;
      } catch (error) {
        failed(error);
      }
    }
    await deps.service.disconnect(user, id, github, { hooksRemoved, erasing });
  }

  return {
    async start(user: string, id: string): Promise<TIntegrationDisconnect | null> {
      if (!(await accounts.beginRemoval(user, id))) return null;
      // From this point an interrupted request is an accepted removal. A restart picks it up.
      void finish(user, id).catch(failed);
      return { revoked: false, pending: true };
    },
    async recover(limit: number): Promise<void> {
      for (const { user, id, tenantId } of await accounts.pendingRemovals(limit)) {
        await tenantStorage.run({ tenantId }, () => finish(user, id)).catch(failed);
      }
    },
    async erase(user: string): Promise<void> {
      await deps.connections.withdrawAdded(user);
      const [owned, tokens] = await Promise.all([
        accounts.list(user, { provider: 'github' }),
        deps.connections.withdrawnBy(user),
      ]);
      // A pasted token has no integration grant. Its own connection holds the only copy.
      const direct = tokens.filter((item) => item.integration == null);
      await Promise.all([
        ...owned.map(({ id }) => finish(user, id, true).catch(failed)),
        ...direct.map(({ id }) => deps.sweep([id], true).catch(failed)),
      ]);
      // No tombstone may retain a deleted person's token for the next reconcile pass.
      for (const connection of tokens) await deps.forget(connection);
    },
  };
}
