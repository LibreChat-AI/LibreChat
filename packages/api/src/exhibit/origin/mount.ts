import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { tenantStorage } from '@librechat/data-schemas';
import { EXHIBITS_CONFIG_KEY } from 'librechat-data-provider';
import type { AppConfig, ExhibitMethods, ServedArtifactFile } from '@librechat/data-schemas';
import type { Application } from 'express';
import type { ArtifactStore } from '../store';
import type { ViewGrant } from './token';
import { createClosedOrigin, createOriginHandler } from './handler';
import { getSafeErrorMetadata } from '~/utils/errors';
import { resolveArtifactOrigin } from './address';
import { loadReaderBundle } from './reader';
import { createViewTokens } from './token';

export interface OriginMountDeps {
  db: Pick<ExhibitMethods, 'getServedArtifact' | 'getServedContent'>;
  store: Pick<ArtifactStore, 'read'>;
  loadConfig: () => Promise<AppConfig | undefined>;
  env: {
    DOMAIN_CLIENT?: string;
    DOMAIN_SERVER?: string;
    CREDS_KEY?: string;
    CREDS_KEY_PREVIOUS?: string;
  };
  logger: { error: (...args: unknown[]) => void };
}

const isUrl = (value?: string): value is string => value !== undefined && URL.canParse(value);

/** The address of a view names the tenant, because whoever opens it has no session. */
const within = <T>({ tenantId }: ViewGrant, run: () => Promise<T>): Promise<T> =>
  tenantId === undefined ? run() : tenantStorage.run({ tenantId }, run);

/**
 * Serves artifact content on the origin set in `exhibits.origin`. Without that setting nothing is
 * added. With a wrong one the server starts without artifact content and says why: there is no
 * fallback, because the only other origin is the one that holds the session. When something else
 * is missing, the address stays closed.
 */
export function createArtifactMount(
  deps: OriginMountDeps,
): (app: Application, config?: AppConfig) => Promise<void> {
  const { db, store, env, logger } = deps;

  async function loadContent(
    grant: ViewGrant,
    file: ServedArtifactFile,
  ): Promise<string | Buffer | null> {
    const found = await db.getServedContent(grant.artifactId, file);
    if (!found) {
      return null;
    }
    if ('content' in found) {
      return found.content;
    }
    const { tenantId } = grant;
    return store.read({ storage: found.storage, tenantId }, await deps.loadConfig());
  }

  return async (app, config) => {
    const settings = config?.[EXHIBITS_CONFIG_KEY]?.origin;
    const origin = resolveArtifactOrigin({
      ...settings,
      appUrls: [env.DOMAIN_CLIENT, env.DOMAIN_SERVER].filter(isUrl),
    });
    if (!origin.ok) {
      if (origin.error.code !== 'missing') {
        logger.error('[exhibit] exhibits.origin cannot be used', origin.error);
      }
      return;
    }
    const tokens = createViewTokens({ current: env.CREDS_KEY, previous: env.CREDS_KEY_PREVIOUS });
    const paths: Record<string, string | undefined> = config?.paths ?? {};
    const { dist, publicPath } = paths;
    if (!tokens || !dist || !publicPath) {
      logger.error('[exhibit] Artifacts need CREDS_KEY and a built client');
      app.use(createClosedOrigin(origin.value));
      return;
    }
    try {
      const [view, shim, reader] = await Promise.all([
        readFile(path.join(publicPath, 'exhibit/view.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/shim.js'), 'utf8'),
        loadReaderBundle(path.join(dist, 'exhibit')),
      ]);
      app.use(
        createOriginHandler<ServedArtifactFile>({
          tokens,
          reader,
          origin: origin.value,
          scripts: { view, shim },
          loadVersion: (grant) => within(grant, () => db.getServedArtifact(grant)),
          loadContent: (grant, file) => within(grant, () => loadContent(grant, file)),
          onError: (error) =>
            logger.error('[exhibit] Content request failed', getSafeErrorMetadata(error)),
        }),
      );
    } catch (error) {
      logger.error(
        '[exhibit] The artifact pages are missing. Build the client with `npm run frontend`',
        getSafeErrorMetadata(error),
      );
      app.use(createClosedOrigin(origin.value));
    }
  };
}
