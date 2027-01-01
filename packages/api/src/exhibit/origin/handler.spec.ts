import express from 'express';
import request from 'supertest';
import { gzipSync } from 'node:zlib';
import type { Express } from 'express';
import type { ServedVersion, OriginHandlerDeps } from './handler';
import type { ServedGrant, ViewGrant } from './token';
import type { ReaderBundle } from './reader';
import { resolveArtifactOrigin } from './address';
import { createOriginHandler } from './handler';
import { createViewTokens } from './token';

const APP_HOST = 'chat.example.com';
const HOST = 'artifacts.example.com';
const grant: ViewGrant = {
  userId: 'viewer_1',
  credentials: 0,
  artifactId: 'artifact_1',
  version: 2,
  tenantId: 'acme',
};
const files: Record<string, string> = {
  'index.html': '<!doctype html><h1>Hi</h1>',
  'data/täble 1.json': '{"a":1}',
  'run.bin': 'x',
  'parts/view': 'a file that is only called so',
};
const version: ServedVersion = {
  kind: 'html',
  entry: 'index.html',
  files: Object.keys(files).map((path, i) => ({ path, sha256: `hash${i}` })),
};

const bundle = new Map([
  ['main-1.js', Buffer.from('plain')],
  ['main-1.js.gz', gzipSync('packed')],
]);
const reader: ReaderBundle = {
  entry: 'main-1.js',
  styles: ['main-2.css'],
  read: async (name) => bundle.get(name),
};

function setup(
  extra: Partial<OriginHandlerDeps> = {},
  url = `https://${HOST}`,
): { app: Express; deps: OriginHandlerDeps; path: (file: string, for_?: ViewGrant) => string } {
  const origin = resolveArtifactOrigin({ url, appUrls: [`https://${APP_HOST}`] });
  const tokens = createViewTokens({ current: 'c3'.repeat(32) });
  if (!origin.ok || !tokens) {
    throw new Error('setup');
  }
  const deps: OriginHandlerDeps = {
    tokens,
    reader,
    origin: origin.value,
    scripts: {
      view: 'view();',
      shim: 'shim();',
      mark: 'mark();',
      check: 'check();',
      visual: 'visual();',
    },
    /** Stands in for the query: one version of one artifact in one tenant exists. */
    loadVersion: jest.fn(async (asked: ServedGrant) =>
      asked.artifactId === grant.artifactId &&
      asked.version === grant.version &&
      asked.tenantId === grant.tenantId
        ? version
        : null,
    ),
    loadContent: jest.fn(async (_grant, file) => files[file.path] ?? null),
    onError: jest.fn(),
    ...extra,
  };
  const app = express();
  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    next();
  });
  app.use(createOriginHandler(deps));
  app.use((_req, res) => {
    res.send('librechat');
  });
  return {
    app,
    deps,
    path: (file, asked = grant) => `/exhibit/${tokens.sign(asked).token}/${file}`,
  };
}

/** As a browser asks for something inside a frame. */
const get = (app: Express, path: string, host = HOST): request.Test =>
  request(app).get(path).set('Host', host).set('Sec-Fetch-Dest', 'iframe');

describe('createOriginHandler', () => {
  it('keeps the two hosts apart', async () => {
    const { app, path, deps } = setup();
    expect((await get(app, '/c/new', APP_HOST)).text).toBe('librechat');
    expect((await get(app, path('files/index.html'), APP_HOST)).status).toBe(404);
    for (const other of ['/', '/c/new', '/api/config', '/exhibit', '/exhibit/']) {
      const response = await get(app, other);
      expect(response.status).toBe(404);
      expect(response.text).not.toContain('librechat');
    }
    expect(deps.loadVersion).not.toHaveBeenCalled();
  });

  it('serves a file with its own policy and no cookies', async () => {
    const { app, path } = setup();
    const response = await get(app, path('files/data/t%C3%A4ble%201.json'));
    expect(response.status).toBe(200);
    expect(response.text).toBe('{"a":1}');
    expect(response.headers).toMatchObject({
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
      'cache-control': 'private, no-cache',
      vary: 'Sec-Fetch-Dest, Origin',
    });
    expect(response.headers).not.toHaveProperty('x-frame-options');
    expect(response.headers).not.toHaveProperty('set-cookie');
    const policy = response.headers['content-security-policy'];
    const base = `https://${HOST}${path('files/')}`;
    expect(policy).toContain('sandbox allow-scripts allow-forms;');
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`connect-src ${base};`);
    expect(policy).toContain(`frame-ancestors https://${APP_HOST} https://${HOST}`);
    expect(policy).not.toContain("'self'");
    expect(policy).not.toContain('unsafe-eval');
  });

  it('has two pages that differ only in the header a live page depends on', async () => {
    const { app, deps } = setup();
    const open = await get(app, '/exhibit/check/open');
    const closed = await get(app, '/exhibit/check/closed');
    expect([open.status, closed.status]).toEqual([200, 200]);
    expect(open.headers).not.toHaveProperty('connection-allowlist');
    expect(closed.headers['connection-allowlist']).toBe('(response-origin)');
    expect(open.text).toBe(closed.text);
    const policy = open.headers['content-security-policy'];
    expect(closed.headers['content-security-policy']).toBe(policy);
    expect(policy).toContain(`connect-src https://${APP_HOST};`);
    expect(policy).toContain(`frame-ancestors https://${APP_HOST}`);

    const [, script] = /src="https:\/\/[^/]+([^"]+)"/.exec(open.text) ?? [];
    expect((await get(app, script)).text).toBe('check();');
    expect((await get(app, '/exhibit/check/other')).status).toBe(404);
    expect(deps.loadVersion).not.toHaveBeenCalled();
  });

  it('lets the check hear that LibreChat has no such page', async () => {
    const { app } = setup();
    const { status, headers } = await get(app, '/exhibit/check', APP_HOST);
    expect(status).toBe(404);
    expect(headers['cross-origin-resource-policy']).toBe('cross-origin');
  });

  it('never guesses a type', async () => {
    const { app, path } = setup();
    const response = await get(app, path('files/run.bin'));
    expect(response.headers['content-type']).toBe('application/octet-stream');
  });

  it.each([
    ['<!doctype html><h1>Hi</h1>', '<!doctype html>', '<h1>Hi</h1>'],
    [
      '\uFEFF\n<!-- a > b -->\n<!DOCTYPE HTML PUBLIC "x">\n<p>',
      '\uFEFF\n<!-- a > b -->\n<!DOCTYPE HTML PUBLIC "x">',
      '\n<p>',
    ],
    ['<h1>No doctype</h1>', '', '<h1>No doctype</h1>'],
    ['<!--><!doctype html><p>', '<!--><!doctype html>', '<p>'],
    ['<!-- open <!doctype html><p>', '', '<!-- open <!doctype html><p>'],
    ['<!-- a -->'.repeat(5000) + '<p>', '', '<!-- a -->'.repeat(5000) + '<p>'],
  ])('puts our script first but after the doctype', async (page, before, after) => {
    const { app, path } = setup({ loadContent: async () => page });
    const { text } = await get(app, path('files/index.html'));
    const tag =
      /<script src="(https:\/\/artifacts\.example\.com(\/exhibit\/shim-[a-f0-9]{16}\.js))" data-mark="([^"]+)"><\/script>/.exec(
        text,
      );
    expect(text).toBe(before + tag?.[0] + after);
    const script = await get(app, tag?.[2] ?? '');
    expect(script.text).toBe('shim();');
    expect(script.headers['cache-control']).toContain('immutable');
    const mark = await get(app, new URL(tag?.[3] ?? '').pathname);
    expect(mark.text).toBe('mark();');
  });

  it.each([
    ['html', 'index.html', false],
    ['html', 'drawing.svg', true],
    ['document', 'report.md', false],
  ] as const)('marks a %s with entry %s as unable to report: %s', async (kind, entry, isPlain) => {
    const loadVersion = async () => ({ kind, entry, files: [] });
    const { app, path } = setup({ loadVersion });
    expect((await get(app, path('view'))).text.includes(' data-plain>')).toBe(isPlain);
  });

  it('frames the entry file in our page', async () => {
    const { app, path } = setup();
    const response = await get(app, path('view'));
    const base = `https://${HOST}${path('files/')}`;
    expect(response.text).toContain(`data-src="${base}index.html"`);
    expect(response.text).toContain('<iframe sandbox="allow-scripts allow-forms"');
    const policy = response.headers['content-security-policy'];
    expect(policy).toContain(`frame-src ${base};`);
    expect(policy).toMatch(
      /script-src https:\/\/artifacts\.example\.com\/exhibit\/view-[a-f0-9]{16}\.js;/,
    );
    expect(policy).toMatch(/frame-ancestors https:\/\/chat\.example\.com$/);
  });

  it('answers 304 without reading the content', async () => {
    const { app, path, deps } = setup();
    const { headers } = await get(app, path('files/index.html'));
    const again = await get(app, path('files/index.html')).set('If-None-Match', headers.etag);
    expect(again.status).toBe(304);
    expect(again.headers['content-security-policy']).toBe(headers['content-security-policy']);
    expect(deps.loadContent).toHaveBeenCalledTimes(1);
  });

  const { artifactId, version: number, tenantId } = grant;
  const shared = { artifactId, version: number, tenantId };
  const grants: [string, ViewGrant][] = [
    ['a person', grant],
    ['a public link', { ...shared, linkId: 'link_1', revision: 1, newest: true }],
    ['a shared chat', { ...shared, shareId: 'share_1' }],
  ];

  it.each(grants)('connects every page to its own origin only, for %s', async (_who, asked) => {
    const { app, path } = setup();
    const read = setup({ loadVersion: async () => ({ ...version, kind: 'document' }) });
    const page = await get(app, path('files/index.html', asked));
    const { etag } = page.headers;
    const answers = [
      page,
      await get(app, path('files/index.html', asked)).set('If-None-Match', etag),
      await get(app, path('view', asked)),
      await get(read.app, read.path('reader', asked)),
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 304, 200, 200]);
    for (const { headers } of answers) {
      expect(headers['connection-allowlist']).toBe('(response-origin)');
    }
    expect((await get(app, '/c/new', APP_HOST)).headers).not.toHaveProperty('connection-allowlist');
  });

  describe('a live version', () => {
    const scripts = {
      'index.html': '<!doctype html><script src="app.js"></script>',
      'app.js': 'x()',
    };
    const live: ServedVersion = {
      kind: 'html',
      entry: 'index.html',
      files: Object.keys(scripts).map((path) => ({ path, sha256: path })),
      live: { links: ['https://example.com/?a="1"&b=2'] },
    };
    const liveGrant: ViewGrant = { ...grant, live: true };
    const setupLive = (extra: Partial<OriginHandlerDeps> = {}) =>
      setup({
        loadVersion: async () => live,
        loadContent: async (_grant, { path }) => new Map(Object.entries(scripts)).get(path) ?? null,
        ...extra,
      });
    const scriptPolicy = (policy: string): string => /script-src ([^;]*)/.exec(policy)?.[1] ?? '';

    it('runs its own script files and nothing else', async () => {
      const { app, path } = setupLive();
      const base = `https://${HOST}${path('files/', liveGrant)}`;
      for (const file of ['index.html', 'app.js']) {
        const { headers } = await get(app, path(`files/${file}`, liveGrant));
        const allowed = scriptPolicy(headers['content-security-policy']).split(' ');
        expect(allowed).toEqual([
          base,
          expect.stringMatching(/\/exhibit\/shim-\w+\.js$/),
          expect.stringMatching(/\/exhibit\/mark-\w+\.js$/),
        ]);
        expect(headers['connection-allowlist']).toBe('(response-origin)');
      }
      const { app: other, path: at } = setup();
      const loose = await get(other, at('files/index.html'));
      expect(scriptPolicy(loose.headers['content-security-policy'])).toContain("'unsafe-inline'");
    });

    it('puts one line without a break in front of each script file, and nowhere else', async () => {
      const { app, path } = setupLive();
      const script = await get(app, path('files/app.js', liveGrant));
      expect(script.text).toMatch(/^with\(\{\}\)\{\}(delete this\.\w+;){3}x\(\)$/);
      const { text } = await get(app, path('files/index.html', liveGrant));
      expect(text).toMatch(
        /^<!doctype html><script src="[^"]+" data-mark="[^"]+" data-live><\/script><script src/,
      );
      const { app: other, path: at } = setupLive({
        loadVersion: async () => ({ ...live, live: undefined }),
      });
      expect((await get(other, at('files/app.js'))).text).toBe('x()');
      expect((await get(other, at('files/index.html'))).text).not.toContain('data-live');
    });

    it('offers to load everything again in a place whose address does not work any more', async () => {
      const { app, path } = setup();
      const { app: gone, path: at } = setup({ loadVersion: async () => null });
      const answers = await Promise.all([
        get(app, '/exhibit/made-up/embed/stock'),
        get(gone, at('embed/stock')),
      ]);
      for (const { status, text, headers } of answers) {
        expect(status).toBe(404);
        expect(text).toContain(' data-lost ');
        expect(text).not.toContain('data-ticket');
        expect(headers['cache-control']).toContain('no-store');
        expect(headers['content-security-policy']).toContain("frame-src 'none'");
      }
      /** Only for a place that the page has, and nothing else says more than before. */
      for (const file of ['embed/other', 'files/index.html', 'view']) {
        const { text } = await (file.startsWith('embed')
          ? get(app, path(file))
          : get(gone, at(file)));
        expect(text).toBe('Not found');
      }
    });

    it('tells the page which places it has, and an artifact in one of them nothing', async () => {
      const embeds = [
        { name: 'stock', artifactId: 'two' },
        { name: 'opening-hours', artifactId: 'three' },
      ];
      const { app, path } = setupLive({ loadVersion: async () => ({ ...live, embeds }) });
      const { text } = await get(app, path('files/index.html', liveGrant));
      expect(text).toContain(' data-live data-embeds="stock opening-hours"></script>');
      const { app: other, path: at } = setupLive();
      expect((await get(other, at('files/index.html', liveGrant))).text).not.toContain(
        'data-embeds',
      );
    });

    it('is loaded again when that line changes', async () => {
      const { app, path } = setupLive();
      const address = path('files/app.js', liveGrant);
      const { etag } = (await get(app, address)).headers;
      expect(etag).toMatch(/^"app\.js-[0-9a-f]{16}"$/);
      expect((await get(app, address).set('If-None-Match', etag)).status).toBe(304);
      expect((await get(app, address).set('If-None-Match', '"app.js"')).status).toBe(200);
    });

    it('is strict also under an address that an older server has made', async () => {
      const { app, path } = setupLive();
      const { text, headers } = await get(app, path('files/app.js'));
      expect(text).toMatch(/^with/);
      expect(headers['content-security-policy']).not.toContain("script-src 'unsafe-inline'");
    });

    it('tells the page around it which addresses may be opened', async () => {
      const { app, path } = setupLive();
      const { text } = await get(app, path('view', liveGrant));
      expect(text).toContain(
        ' data-links="[&#34;https://example.com/?a=\\&#34;1\\&#34;&#38;b=2&#34;]"',
      );
      const { app: other, path: at } = setup();
      expect((await get(other, at('view'))).text).not.toContain('data-links');
    });
  });

  describe('what a proxy may do', () => {
    const PAGE = 'private, no-cache, no-transform';

    it.each(grants)('forbids changes to every page, for %s', async (_who, asked) => {
      const { app, path } = setup();
      const read = setup({ loadVersion: async () => ({ ...version, kind: 'document' }) });
      const pages = [
        await get(app, path('view', asked)),
        await get(app, path('files/index.html', asked)),
        await get(read.app, read.path('view', asked)),
        await get(read.app, read.path('reader', asked)),
      ];
      for (const { status, headers } of pages) {
        expect(status).toBe(200);
        expect(headers['content-type']).toMatch(/^text\/html/);
        expect(headers['cache-control']).toBe(PAGE);
      }
      const { etag } = pages[1].headers;
      const again = await get(app, path('files/index.html', asked)).set('If-None-Match', etag);
      expect(again.status).toBe(304);
      expect(again.headers['cache-control']).toBe(PAGE);
    });

    it.each(grants)('leaves everything else as it was, for %s', async (_who, asked) => {
      const { app, path } = setup();
      for (const file of ['data/t%C3%A4ble%201.json', 'run.bin', 'parts/view']) {
        const { status, headers } = await get(app, path(`files/${file}`, asked));
        expect(status).toBe(200);
        expect(headers['cache-control']).toBe('private, no-cache');
      }
      const missing = await get(app, path('files/nope.html', asked));
      expect(missing.status).toBe(404);
      expect(missing.headers['cache-control']).toBe('no-store');
    });
  });

  it('is 404 for another artifact, version or tenant, and for unknown files', async () => {
    const { app, path } = setup();
    const paths = [
      path('files/index.html', { ...grant, artifactId: 'artifact_2' }),
      path('files/index.html', { ...grant, version: 1 }),
      path('files/index.html', { ...grant, tenantId: 'other' }),
      path('files/index.html', { ...grant, tenantId: undefined }),
      path('files/nope.js'),
      path('files/'),
      path('files/%E0%A4%A'),
      path('files/..%2Findex.html'),
      path('other'),
      '/exhibit/forged.token/files/index.html',
    ];
    for (const asked of paths) {
      expect((await get(app, asked)).status).toBe(404);
    }
  });

  it('does not serve one artifact from the host of another', async () => {
    const { app, path, deps } = setup({}, 'https://{artifact}.example.net');
    const own = new URL(deps.origin.of(grant.artifactId)).host;
    const foreign = new URL(deps.origin.of('artifact_2')).host;
    expect((await get(app, path('files/index.html'), own)).status).toBe(200);
    expect((await get(app, path('files/index.html'), foreign)).status).toBe(404);
  });

  describe('outside of the frame', () => {
    const pages = ['view', 'files/index.html'];
    const ask = async (header: string, value: string, file: string): Promise<number> => {
      const { app, path } = setup();
      return (await get(app, path(file)).set(header, value)).status;
    };

    it.each(['document', 'object', 'embed'])('is not there as a %s', async (dest) => {
      for (const file of pages) {
        expect(await ask('Sec-Fetch-Dest', dest, file)).toBe(404);
      }
    });

    it('shows the page around an artifact to a frame only, and files to what asks for them', async () => {
      expect(await ask('Sec-Fetch-Dest', 'empty', 'view')).toBe(404);
      expect(await ask('Sec-Fetch-Dest', 'empty', 'files/index.html')).toBe(200);
      expect(await ask('Sec-Fetch-Dest', 'empty', 'files/parts/view')).toBe(200);
    });

    it('is not read by a script of another site', async () => {
      for (const file of pages) {
        expect(await ask('Origin', 'https://evil.example.com', file)).toBe(404);
        expect(await ask('Origin', 'null', file)).toBe(200);
      }
    });

    it('needs the header on https, where every browser sends it, and not on http', async () => {
      for (const [scheme, status] of [
        ['https', 404],
        ['http', 200],
      ] as const) {
        const { app, path } = setup({}, `${scheme}://${HOST}`);
        for (const file of pages) {
          expect((await request(app).get(path(file)).set('Host', HOST)).status).toBe(status);
        }
      }
    });

    it('shows the page around a visual to a frame of our site only', async () => {
      const { app } = setup();
      const ask = (headers: Record<string, string>) =>
        request(app)
          .get('/exhibit/visual')
          .set({ Host: HOST, ...headers });
      const page = await ask({ 'Sec-Fetch-Dest': 'iframe' });
      expect(page.status).toBe(200);
      expect(page.text).toMatch(/src="https:\/\/[^"]+\/exhibit\/visual-[a-f0-9]{16}\.js"/);
      expect(page.text).toContain(`data-hosts="https://${APP_HOST}"`);
      const policy = page.headers['content-security-policy'];
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain(`frame-ancestors https://${APP_HOST}`);
      expect(policy).not.toContain('connect-src');
      expect((await ask({ 'Sec-Fetch-Dest': 'document' })).status).toBe(404);
      expect((await ask({ 'Sec-Fetch-Dest': 'empty' })).status).toBe(404);
      expect((await ask({ 'Sec-Fetch-Dest': 'iframe', Host: APP_HOST })).status).toBe(404);
    });

    it('answers no other method', async () => {
      const { app, path } = setup();
      const post = request(app).post(path('files/index.html')).set('Host', HOST);
      expect((await post.set('Sec-Fetch-Dest', 'empty')).status).toBe(404);
    });
  });

  it('reports a failed read without details', async () => {
    const error = new Error('PRIVATE connection string');
    const { app, path, deps } = setup({ loadContent: () => Promise.reject(error) });
    const response = await get(app, path('files/index.html'));
    expect(response.status).toBe(500);
    expect(response.text).toBe('Something went wrong');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers.etag ?? '').not.toContain('hash');
    expect(deps.onError).toHaveBeenCalledWith(error);
  });

  describe('documents and diagrams', () => {
    const served = (kind: ServedVersion['kind'], entry = 'a "b".md') =>
      setup({
        loadVersion: async () => ({
          kind,
          entry,
          files: [{ path: entry, sha256: 'hash' }],
        }),
      });

    it.each(['document', 'diagram'] as const)('shows a %s in the reader', async (kind) => {
      const { app, path } = served(kind);
      const base = `https://${HOST}`;
      const view = await get(app, path('view'));
      expect(view.text).toContain(`data-src="${base}${path('reader')}"`);
      /** The whole address, so the frame cannot be led to a file of the artifact either. */
      expect(view.headers['content-security-policy']).toContain(
        `frame-src ${base}${path('reader')};`,
      );

      const page = await get(app, path('reader'));
      expect(page.status).toBe(200);
      expect(page.text).toContain(`data-kind="${kind}"`);
      expect(page.text).toContain(`data-src="${base}${path('files/a%20%22b%22.md')}"`);
      expect(page.text).toContain(`href="${base}/exhibit/reader/main-2.css"`);
      const policy = page.headers['content-security-policy'];
      const scripts = /script-src ([^;]+);/.exec(policy)?.[1] ?? '';
      expect(scripts.split(' ')).toEqual([
        `${base}/exhibit/reader/`,
        expect.stringMatching(/\/exhibit\/shim-[a-f0-9]{16}\.js$/),
        expect.stringMatching(/\/exhibit\/mark-[a-f0-9]{16}\.js$/),
      ]);
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain('sandbox allow-scripts allow-forms;');
      expect(policy).toContain(`connect-src ${base}${path('files/')};`);
    });

    it('shows an SVG diagram directly without a reader', async () => {
      const { app, path } = served('diagram', 'drawing.SvG');
      const view = await get(app, path('view'));
      expect(view.text).toContain(`data-src="https://${HOST}${path('files/drawing.SvG')}"`);
      expect((await get(app, path('reader'))).status).toBe(404);
    });

    it('has no reader for a page, and none in a tab', async () => {
      const html = setup();
      expect((await get(html.app, html.path('reader'))).status).toBe(404);
      const { app, path } = served('document');
      const tab = await get(app, path('reader')).set('Sec-Fetch-Dest', 'document');
      expect(tab.status).toBe(404);
    });

    it('serves the bundle, packed for a browser that takes it', async () => {
      const { app } = setup();
      const plain = await get(app, '/exhibit/reader/main-1.js').set('Accept-Encoding', 'identity');
      expect(plain.text).toBe('plain');
      expect(plain.headers).not.toHaveProperty('content-encoding');
      expect(plain.headers).toMatchObject({
        vary: 'Sec-Fetch-Dest, Origin, Accept-Encoding',
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=31536000, immutable',
      });
      const packed = await get(app, '/exhibit/reader/main-1.js').set('Accept-Encoding', 'gzip');
      expect(packed.headers['content-encoding']).toBe('gzip');
      expect(packed.text).toBe('packed');
      expect((await get(app, '/exhibit/reader/missing.js')).status).toBe(404);
      expect((await get(app, '/exhibit/reader/main-1.js', APP_HOST)).status).toBe(404);
    });
  });
});
