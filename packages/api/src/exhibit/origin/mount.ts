import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { AppConfig, ExhibitMethods, ServedArtifactFile } from '@librechat/data-schemas';
import type { Application } from 'express';
import type { ServedVersionDeps } from './versions';
import type { ArtifactStore } from '../store';
import type { ServedGrant } from './token';
import type { OriginEnv } from './link';
import { createClosedOrigin, createOriginHandler } from './handler';
import { createServedVersions, inTenantOf } from './versions';
import { configuredOrigin, configuredTokens } from './link';
import { getSafeErrorMetadata } from '~/utils/errors';
import { loadReaderBundle } from './reader';

export interface OriginMountDeps extends Omit<ServedVersionDeps, 'db'> {
  db: ServedVersionDeps['db'] & Pick<ExhibitMethods, 'getServedContent'>;
  store: Pick<ArtifactStore, 'read'>;
  loadConfig: () => Promise<AppConfig | undefined>;
  env: OriginEnv;
  logger: { error: (...args: unknown[]) => void };
}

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
  const versions = createServedVersions(deps);

  async function loadContent(
    grant: ServedGrant,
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
    const origin = configuredOrigin(env, config);
    if (!origin.ok) {
      if (origin.error.code !== 'missing') {
        logger.error('[exhibit] exhibits.origin cannot be used', origin.error);
      }
      return;
    }
    const tokens = configuredTokens(env);
    const paths: Record<string, string | undefined> = config?.paths ?? {};
    const { dist, publicPath } = paths;
    if (!tokens || !dist || !publicPath) {
      logger.error(
        tokens
          ? '[exhibit] Artifacts need a built client'
          : '[exhibit] Artifacts stay closed: CREDS_KEY is a retired default or not 64 hex characters. Set your own with `openssl rand -hex 32` and restart. Data saved with the old key cannot be read with a new one: people have to save their API keys and connected accounts again, and two-factor sign-in has to be reset for those who use it.',
      );
      app.use(createClosedOrigin(origin.value));
      return;
    }
    try {
      const [view, shim, mark, check, visual, reader] = await Promise.all([
        readFile(path.join(publicPath, 'exhibit/view.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/shim.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/mark.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/check.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/visual.js'), 'utf8'),
        loadReaderBundle(path.join(dist, 'exhibit')),
      ]);
      app.use(
        createOriginHandler<ServedArtifactFile>({
          tokens,
          reader,
          origin: origin.value,
          scripts: { view, shim, mark, check, visual },
          loadVersion: versions.load,
          loadContent: (grant, file) => inTenantOf(grant, () => loadContent(grant, file)),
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
