import http from 'node:http';
import express from 'express';
import { build, createServer } from 'vite';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import type * as OriginModule from '../../packages/api/src/exhibit/origin/index.ts';
import type { Fixture } from './versions.mts';
import { fixtures } from './versions.mts';

/** A key for this page only. It signs addresses of made-up artifacts on this machine. */
const KEY = '5e'.repeat(32);
const HOURS = 3_600_000;

export interface ExhibitServer {
  url: string;
  /** The same gallery on a host that shares a site, and so a browser cache, with the artifacts. */
  siblingUrl: string;
  close: () => Promise<void>;
}

const root = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Serves artifacts the way LibreChat does, through the same handler, without LibreChat: no
 * account, no agent, no database. The gallery is on `localhost`, the artifacts on
 * `artifacts.localhost`, both on one port.
 */
export async function startExhibitServer({
  port = 4280,
  versions = fixtures,
  panel = false,
}: {
  port?: number;
  versions?: Record<string, Fixture>;
  /** Also builds LibreChat's panel and serves it on `/panel/`. */
  panel?: boolean;
} = {}): Promise<ExhibitServer> {
  const vite = await createServer({
    root: root('packages/api'),
    configFile: false,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const module: typeof OriginModule = await vite.ssrLoadModule('/src/exhibit/origin/index.ts');
  const url = `http://localhost:${port}`;
  const siblingUrl = `http://chat.artifacts.localhost:${port}`;
  const origin = module.resolveArtifactOrigin({
    url: `http://artifacts.localhost:${port}`,
    appUrls: [url, siblingUrl],
    frameAncestors: [url, siblingUrl],
  });
  const tokens = module.createViewTokens({ current: KEY });
  if (!origin.ok || !tokens) {
    throw new Error('The artifact origin could not be set up');
  }
  const readerDir = root('e2e/exhibit/.reader');
  await build({
    configFile: root('client/vite.exhibit.config.ts'),
    logLevel: 'error',
    build: { outDir: readerDir },
  });
  if (panel) {
    await build({ configFile: root('e2e/exhibit/panel/vite.config.mts'), logLevel: 'error' });
  }
  const [reader, view, shim, gallery] = await Promise.all([
    module.loadReaderBundle(readerDir),
    readFile(root('client/public/exhibit/view.js'), 'utf8'),
    readFile(root('client/public/exhibit/shim.js'), 'utf8'),
    readFile(root('e2e/exhibit/gallery.html'), 'utf8'),
  ]);

  const app = express();
  app.use(
    module.createOriginHandler({
      tokens,
      origin: origin.value,
      reader,
      scripts: { view, shim },
      loadVersion: async ({ artifactId }) => {
        const version = versions[artifactId];
        return version
          ? {
              kind: version.kind,
              entry: version.entry,
              files: Object.entries(version.files).map(([path, text]) => ({
                path,
                sha256: sha256(text),
              })),
            }
          : null;
      },
      loadContent: async ({ artifactId }, { path }) => {
        const version = versions[artifactId];
        if (version?.delay) {
          await setTimeout(version.delay);
        }
        return version?.unreadable ? null : (version?.files[path] ?? null);
      },
      onError: (error) => console.error(error),
    }),
  );
  app.get('/cases', (_req, res) => {
    res.json(
      Object.entries(versions).map(([id, { title, kind, expired }]) => {
        const sign = (at: number) => {
          const { token, expiresAt } = tokens.sign({ artifactId: id, version: 1 }, at);
          const url = `${origin.value.of(id)}/exhibit/${token}/view`;
          return { url, expiresAt: expiresAt.getTime() };
        };
        const old = sign(Date.now() - 3 * HOURS);
        const address = expired ? old : sign(Date.now());
        return { id, title, kind, url: address.url, address, old };
      }),
    );
  });
  app.use('/panel', express.static(root('e2e/exhibit/.panel')));
  app.get('/', (_req, res) => {
    res.type('html').send(gallery);
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url,
    siblingUrl,
    close: async () => {
      server.closeAllConnections();
      await Promise.all([new Promise((resolve) => server.close(resolve)), vite.close()]);
    },
  };
}
