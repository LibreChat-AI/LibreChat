import http from 'node:http';
import express from 'express';
import { createServer } from 'vite';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import type * as ContentModule from '../../packages/api/src/exhibit/origin/content.ts';
import type * as OriginModule from '../../packages/api/src/exhibit/origin/index.ts';
import type { Fixture } from './versions.mts';
import { fixtures } from './versions.mts';
import { createLibrary } from './library.mts';
import { boardHost } from './board.mts';

/** A key for this page only. It signs addresses of made-up artifacts on this machine. */
const KEY = '5e'.repeat(32);
const HOURS = 3_600_000;

export interface ExhibitServer {
  url: string;
  /** The same gallery on a host that shares a site, and so a browser cache, with the artifacts. */
  siblingUrl: string;
  /** Takes away or gives back the access to an artifact, for everyone. */
  setAccess: (id: string, isOpen: boolean) => void;
  close: () => Promise<void>;
}

const root = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));
/** In a process of its own: the memory of a build, some gigabytes, would stay with the server. */
const build = (config: string, ...options: string[]) =>
  promisify(execFile)(process.execPath, [
    root('node_modules/vite/bin/vite.js'),
    'build',
    '--config',
    root(config),
    '--logLevel',
    'error',
    ...options,
  ]);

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
  hasOwnHosts = false,
}: {
  port?: number;
  versions?: Record<string, Fixture>;
  /** Also builds LibreChat's panel and serves it on `/panel/`. */
  panel?: boolean;
  /** Gives each artifact a host. */
  hasOwnHosts?: boolean;
} = {}): Promise<ExhibitServer> {
  const vite = await createServer({
    root: root('packages/api'),
    resolve: { alias: { '~': root('packages/api/src') } },
    configFile: false,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const module: typeof OriginModule = await vite.ssrLoadModule('/src/exhibit/origin/index.ts');
  const { contentOf }: typeof ContentModule = await vite.ssrLoadModule(
    '/src/exhibit/origin/content.ts',
  );
  const url = `http://localhost:${port}`;
  const siblingUrl = `http://chat.artifacts.localhost:${port}`;
  const origin = module.resolveArtifactOrigin({
    url: `http://${hasOwnHosts ? '{artifact}.' : ''}artifacts.localhost:${port}`,
    appUrls: [url, siblingUrl],
    frameAncestors: [url, siblingUrl],
  });
  const tokens = module.createViewTokens({ current: KEY });
  if (!origin.ok || !tokens) {
    throw new Error('The artifact origin could not be set up');
  }
  const readerDir = root('e2e/exhibit/.reader');
  await build('client/vite.exhibit.config.ts', '--outDir', readerDir);
  if (panel) {
    await build('e2e/exhibit/panel/vite.config.mts');
  }
  const [reader, view, shim, mark, check, visual, gallery] = await Promise.all([
    module.loadReaderBundle(readerDir),
    readFile(root('client/public/exhibit/view.js'), 'utf8'),
    readFile(root('client/public/exhibit/shim.js'), 'utf8'),
    readFile(root('client/public/exhibit/mark.js'), 'utf8'),
    readFile(root('client/public/exhibit/check.js'), 'utf8'),
    readFile(root('client/public/exhibit/visual.js'), 'utf8'),
    readFile(root('e2e/exhibit/gallery.html'), 'utf8'),
  ]);

  const sign = (artifactId: string, version: number, at = Date.now()) => {
    const isLive = versions[artifactId.replace(/^shelved-/, '')]?.live !== undefined;
    const { token, expiresAt } = tokens.sign(
      { userId: 'ana', credentials: 0, artifactId, version, ...(isLive && { live: true }) },
      at,
    );
    const url = `${origin.value.of(artifactId)}/exhibit/${token}/view`;
    return { url, expiresAt: expiresAt.getTime() };
  };
  const library = createLibrary(sign, versions);
  const find = (id: string, number: number): Fixture | undefined =>
    library.find(id, number) ?? versions[id];

  const closed = new Set<string>();
  const app = express();
  app.use(
    module.createOriginHandler({
      tokens,
      origin: origin.value,
      reader,
      scripts: { view, shim, mark, check, visual },
      loadVersion: async (grant) => {
        const { artifactId, version: number } = grant;
        const version = closed.has(artifactId) ? undefined : find(artifactId, number);
        const outer = 'slot' in grant ? grant.outer : undefined;
        /** On a page with live data everything is served strictly. */
        const isStrict = outer && find(outer.artifactId, outer.version)?.live !== undefined;
        return version
          ? {
              kind: version.kind,
              entry: version.entry,
              live: version.live ?? (isStrict ? { links: [] } : undefined),
              ...(!('slot' in grant) && { embeds: version.embeds }),
              files: Object.entries(version.files).map(([path, text]) => ({
                path,
                sha256: sha256(text),
              })),
            }
          : null;
      },
      loadContent: async ({ artifactId, version: number }, { path }) => {
        const version = find(artifactId, number);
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
        const old = sign(id, 1, Date.now() - 3 * HOURS);
        const address = expired ? old : sign(id, 1);
        return { id, title, kind, url: address.url, address, old };
      }),
    );
  });
  /** What the panel reads of a signed-in person and their deployment. */
  app.get('/api/user', (_req, res) => {
    res.json({ id: 'ana', name: 'Ana' });
  });
  app.get('/api/config', (_req, res) => {
    res.json({
      exhibitsEnabled: true,
      openidLoginEnabled: true,
      exhibitsLive: { cacheSeconds: 60, minRefreshSeconds: 60 },
      customVisuals: {
        url: `${origin.value.of('visual')}/exhibit/visual`,
        maxCharacters: 24_000,
        maxPerAnswer: 2,
        maxHeight: 800,
        silentMs: 1_500,
      },
    });
  });
  const failed = new Set<string>();
  app.post('/api/artifacts/embeds', express.json(), async ({ body }, res) => {
    const ticket = tokens.verifyTicket(String(body.ticket));
    if (!ticket) {
      res.status(404).json({ error: { code: 'not_found' } });
      return;
    }
    const { outer, slot } = ticket;
    const place = find(outer.artifactId, outer.version)?.embeds?.find(({ name }) => name === slot);
    if (place?.trouble === 'waits') {
      await setTimeout(10_000);
    }
    if (place?.trouble === 'fails' && !failed.has(body.ticket)) {
      failed.add(body.ticket);
      res.status(500).json({ error: { code: 'server_error' } });
      return;
    }
    const inner = place && !closed.has(place.artifactId) && find(place.artifactId, 1);
    if (!inner) {
      res.json({ isShown: false });
      return;
    }
    const { artifactId, isLive } = place;
    const { token, expiresAt } = tokens.sign({ ...ticket, artifactId, version: 1 });
    const { title, kind, live } = inner;
    res.json({
      ...contentOf(`${origin.value.of(artifactId)}/exhibit/${token}/`, inner),
      kind,
      title,
      artifactId,
      version: 1,
      isShown: true,
      links: live?.links,
      expiresAt: expiresAt.toISOString(),
      ...(isLive && { live: library.callsOf(inner) }),
    });
  });
  app.use('/api/artifacts', library.router);
  app.use('/panel', express.static(root('e2e/exhibit/.panel')));
  app.get('/board', ({ query }, res) => {
    res.type('html').send(boardHost(sign(String(query.case), 1).url));
  });
  app.post('/embeds', express.json(), ({ body }, res) => {
    const ticket = tokens.verifyTicket(String(body.ticket));
    const outer = ticket && versions[ticket.outer.artifactId];
    const id = outer?.embeds?.find(({ name }) => name === ticket?.slot)?.artifactId;
    if (!ticket || !id || closed.has(id)) {
      res.json({ isShown: false });
      return;
    }
    const { title, entry, live } = versions[id];
    const { token } = tokens.sign({ ...ticket, artifactId: id, version: 1 });
    const scope = `${origin.value.of(id)}/exhibit/${token}/files/`;
    res.json({ isShown: true, title, url: scope + entry, scope, links: live?.links });
  });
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
    setAccess: (id, isOpen) => void (isOpen ? closed.delete(id) : closed.add(id)),
    close: async () => {
      server.closeAllConnections();
      await Promise.all([new Promise((resolve) => server.close(resolve)), vite.close()]);
    },
  };
}
