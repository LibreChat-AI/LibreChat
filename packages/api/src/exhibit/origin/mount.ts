import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { tenantStorage } from '@librechat/data-schemas';
import type {
  AppConfig,
  ExhibitMethods,
  ServedArtifact,
  ServedArtifactFile,
} from '@librechat/data-schemas';
import type { Application } from 'express';
import type { PersonGrant, LinkGrant, ChatGrant, ViewGrant } from './token';
import type { OpenPublicLink, PublicArtifact } from '../public';
import type { OpenChatArtifact } from '../chat';
import type { ArtifactStore } from '../store';
import type { ViewerDeps } from './viewer';
import type { OriginEnv } from './link';
import { createClosedOrigin, createOriginHandler } from './handler';
import { configuredOrigin, configuredTokens } from './link';
import { createRecent, createViewerAccess } from './viewer';
import { getSafeErrorMetadata } from '~/utils/errors';
import { loadReaderBundle } from './reader';

/**
 * How long an answer about access and the list of files are used again. A removed grant works for
 * that long at most, and a page with many files costs one lookup. Nothing breaks when another
 * replica does not have it.
 *
 * Not settings: that removed access ends soon is a promise to whoever shares an artifact, and a
 * longer time would break it. When the number of entries is reached, the oldest is looked up again.
 */
const RECENT = { maxAge: 30_000, maxCount: 500 };

export interface OriginMountDeps extends Omit<ViewerDeps, 'db'> {
  db: ViewerDeps['db'] & Pick<ExhibitMethods, 'getServedArtifact' | 'getServedContent'>;
  store: Pick<ArtifactStore, 'read'>;
  /** Remembers its answer itself, so nothing here may keep what it said. */
  openPublicLink: OpenPublicLink;
  openChatArtifact: OpenChatArtifact;
  loadConfig: () => Promise<AppConfig | undefined>;
  env: OriginEnv;
  logger: { error: (...args: unknown[]) => void };
}

/**
 * Whether a link still shows the version of an address. A pinned link shows only that one. One
 * that follows the live version also leaves the pages open that it opened before a change.
 */
const isShown = (link: PublicArtifact, grant: LinkGrant): boolean =>
  link.artifactId === grant.artifactId &&
  link.tenantId === grant.tenantId &&
  (link.version === grant.version || (link.newest && grant.newest));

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
  const viewers = createViewerAccess(deps);
  /** Three, so that visitors of links push out nothing that signed-in people need. */
  const recent = createRecent<ServedArtifact>(RECENT);
  const shown = createRecent<ServedArtifact>(RECENT);
  const chats = createRecent<ServedArtifact>(RECENT);

  /** The link is asked every time. Only the version is kept, and a version never changes. */
  async function loadShown(grant: LinkGrant): Promise<ServedArtifact | null> {
    const link = await deps.openPublicLink(grant.linkId, grant.revision);
    if (!link || !isShown(link, grant)) {
      return null;
    }
    const { tenantId, artifactId, version } = grant;
    const key = JSON.stringify([tenantId, artifactId, version]);
    return shown(key, () => within(grant, () => db.getServedArtifact(grant)));
  }

  async function loadIncluded(grant: ChatGrant): Promise<ServedArtifact | null> {
    const artifact = await deps.openChatArtifact(grant);
    return artifact && artifact.tenantId === grant.tenantId
      ? within(grant, () => db.getServedArtifact(grant))
      : null;
  }

  async function loadRead(grant: PersonGrant): Promise<ServedArtifact | null> {
    const [viewer, version] = await Promise.all([viewers.load(grant), db.getServedArtifact(grant)]);
    return viewer && version && (await viewers.mayRead(viewer, version.id)) ? version : null;
  }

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
      logger.error('[exhibit] Artifacts need CREDS_KEY and a built client');
      app.use(createClosedOrigin(origin.value));
      return;
    }
    try {
      const [view, shim, check, reader] = await Promise.all([
        readFile(path.join(publicPath, 'exhibit/view.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/shim.js'), 'utf8'),
        readFile(path.join(publicPath, 'exhibit/check.js'), 'utf8'),
        loadReaderBundle(path.join(dist, 'exhibit')),
      ]);
      app.use(
        createOriginHandler<ServedArtifactFile>({
          tokens,
          reader,
          origin: origin.value,
          scripts: { view, shim, check },
          loadVersion: (grant) => {
            if ('linkId' in grant) {
              return loadShown(grant);
            }
            if ('shareId' in grant) {
              const { shareId, reader, tenantId, artifactId, version } = grant;
              const who = reader && [reader.tenantId, reader.userId, reader.credentials];
              const key = JSON.stringify([shareId, who, tenantId, artifactId, version]);
              return chats(key, () => loadIncluded(grant));
            }
            const { tenantId, userId, credentials, artifactId, version } = grant;
            const key = JSON.stringify([tenantId, userId, credentials, artifactId, version]);
            return recent(key, () => within(grant, () => loadRead(grant)));
          },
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
