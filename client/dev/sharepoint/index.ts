import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { content, findItem, mimeType } from './files.ts';
import { pickerPage } from './picker.ts';

/**
 * A dev-only SharePoint for working on the picker without a tenant. Vite serves it, and only
 * when it is started with `DEV_SHAREPOINT_MOCK=true` (see `vite.config.ts`), so a build never
 * contains it. It answers the app's own SharePoint endpoints in place of the backend:
 *
 * - `/api/config` and `/api/user` come from the backend with SharePoint switched on (with OpenID
 *   token reuse) and the user marked as signed in with Entra ID, the things a real tenant and
 *   login would provide;
 * - `/api/auth/graph-token` issues a fake token (the backend's on-behalf-of exchange);
 * - `/__sharepoint/_layouts/15/FilePicker.aspx` is the picker, with sites, drives and files;
 * - `/api/auth/sharepoint-download` serves the picked files.
 *
 * `/__sharepoint/` lists scenarios (slow, failing token, failing downloads, no Entra login);
 * the choice is kept in a cookie.
 */

const ROOT = '/__sharepoint';
const COOKIE = 'sharepoint_mock';
/** SharePoint's resource id: the audience the backend expects on a picker token. */
const AUDIENCE = '00000003-0000-0ff1-ce00-000000000000';

const scenarios = {
  default: 'Signed in with Microsoft. Files load and download.',
  slow: 'The picker and each download take a few seconds.',
  unavailable: 'Signed in without Microsoft, so SharePoint cannot be used.',
  'token-error': 'The token exchange fails.',
  'download-error': 'Vendor contract.pdf and Budget FY27.xlsx fail to download.',
} as const;

type Scenario = keyof typeof scenarios;

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const TOKEN_HEADER = encode({ alg: 'none', typ: 'JWT', kid: 'sharepoint-mock' });

function token(scope: string): string {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: AUDIENCE,
    scp: scope.split('/').pop() || 'AllSites.Read',
    tid: 'mock-tenant',
    name: 'Mock user',
    iat: now,
    exp: now + 3600,
  };
  return `${TOKEN_HEADER}.${encode(claims)}.mock`;
}

function scenarioOf(req: IncomingMessage): Scenario {
  const match = /(?:^|;\s*)sharepoint_mock=([a-z-]+)/.exec(req.headers.cookie ?? '');
  const value = match?.[1];
  return value != null && value in scenarios ? (value as Scenario) : 'default';
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' ? value.split(',')[0].trim() : undefined;
}

/** The origin the browser used, so the picker frame loads from the page's own server. */
function originOf(req: IncomingMessage): string {
  const proto = header(req, 'x-forwarded-proto') ?? 'http';
  const host = header(req, 'x-forwarded-host') ?? req.headers.host ?? 'localhost';
  return `${proto}://${host}`;
}

function send(res: ServerResponse, status: number, body: string | Buffer, type: string) {
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

const json = (res: ServerResponse, status: number, body: unknown) =>
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8');

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > 64 * 1024) {
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

/** Fetches the backend's answer for the same request, to change one or two fields of it. */
async function relay(req: IncomingMessage, res: ServerResponse, backend: string) {
  const headers = new Headers();
  for (const name of ['cookie', 'authorization', 'user-agent', 'accept', 'accept-language']) {
    const value = req.headers[name];
    if (typeof value === 'string') {
      headers.set(name, value);
    }
  }
  const response = await fetch(new URL(req.url ?? '/', backend), { headers });
  for (const cookie of response.headers.getSetCookie()) {
    res.appendHeader('Set-Cookie', cookie);
  }
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: response.status, text };
  }
}

function scenarioPage(current: Scenario): string {
  const rows = Object.entries(scenarios)
    .map(([name, about]) => {
      const label = name === current ? `<strong>${name}</strong> (current)` : name;
      return `<li><a href="${ROOT}/scenario/${name}">${label}</a>: ${about}</li>`;
    })
    .join('');
  return `<!doctype html><meta charset="utf-8"><title>SharePoint mock</title><body style="font:15px/1.6 system-ui;max-width:640px;margin:40px auto;padding:0 16px"><h1>SharePoint mock</h1><ul>${rows}</ul><p><a href="/c/new">Back to chat</a></p></body>`;
}

async function handle(req: IncomingMessage, res: ServerResponse, backend: string) {
  const url = new URL(req.url ?? '/', 'http://mock');
  const path = url.pathname;
  const scenario = scenarioOf(req);

  if (path === ROOT || path === `${ROOT}/`) {
    send(res, 200, scenarioPage(scenario), 'text/html; charset=utf-8');
    return true;
  }

  if (path.startsWith(`${ROOT}/scenario/`)) {
    const name = path.slice(`${ROOT}/scenario/`.length);
    if (!(name in scenarios)) {
      json(res, 404, { message: 'Unknown scenario' });
      return true;
    }
    res.statusCode = 302;
    res.setHeader('Set-Cookie', `${COOKIE}=${name}; Path=/; SameSite=Lax`);
    res.setHeader('Location', '/c/new');
    res.end();
    return true;
  }

  if (path === `${ROOT}/_layouts/15/FilePicker.aspx`) {
    const form = new URLSearchParams(req.method === 'POST' ? await readBody(req) : '');
    if (!form.get('access_token')?.startsWith(`${TOKEN_HEADER}.`)) {
      send(res, 401, 'The picker needs a token from the mock.', 'text/plain; charset=utf-8');
      return true;
    }
    const delay = scenario === 'slow' ? 2500 : 700;
    send(
      res,
      200,
      pickerPage({ delay, base: `${originOf(req)}${ROOT}` }),
      'text/html; charset=utf-8',
    );
    return true;
  }

  if (req.method !== 'GET') {
    return false;
  }

  if (path === '/api/config') {
    const answer = await relay(req, res, backend);
    if (answer.body == null) {
      send(res, answer.status, answer.text ?? '', 'text/plain; charset=utf-8');
      return true;
    }
    const base = `${originOf(req)}${ROOT}`;
    json(res, answer.status, {
      ...answer.body,
      sharePointFilePickerEnabled: true,
      /** The backend issues a picker token only when it may reuse the OpenID tokens. */
      openidReuseTokens: true,
      sharePointBaseUrl: base,
      sharePointPickerSharePointScope: `${base}/AllSites.Read`,
    });
    return true;
  }

  if (path === '/api/user') {
    const answer = await relay(req, res, backend);
    if (answer.body == null || answer.status !== 200) {
      send(
        res,
        answer.status,
        answer.body ? JSON.stringify(answer.body) : (answer.text ?? ''),
        'application/json; charset=utf-8',
      );
      return true;
    }
    /** `unavailable` stands for a user who signed in some other way, even on an Entra login. */
    json(res, 200, { ...answer.body, provider: scenario === 'unavailable' ? 'local' : 'openid' });
    return true;
  }

  if (path === '/api/auth/graph-token') {
    if (!req.headers.authorization) {
      json(res, 401, { message: 'Unauthorized' });
      return true;
    }
    await wait(300);
    if (scenario === 'token-error') {
      json(res, 500, { message: 'SharePoint integration request failed' });
      return true;
    }
    const scope = url.searchParams.get('scopes') ?? '';
    json(res, 200, { access_token: token(scope), token_type: 'Bearer', expires_in: 3600, scope });
    return true;
  }

  if (path === '/api/auth/sharepoint-download') {
    const item = findItem(
      url.searchParams.get('driveId') ?? '',
      url.searchParams.get('itemId') ?? '',
    );
    const jitter = [...(item?.id ?? '')].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 500;
    await wait((scenario === 'slow' ? 2200 : 450) + jitter);
    if (!item) {
      json(res, 400, { message: 'A valid SharePoint drive and item are required' });
      return true;
    }
    if (scenario === 'download-error' && item.fails === true) {
      json(res, 404, { message: 'SharePoint file is unavailable' });
      return true;
    }
    const body = content(item);
    res.setHeader('Content-Disposition', 'attachment');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-SharePoint-Content-Type', mimeType(item.name));
    res.setHeader('Content-Length', String(body.length));
    send(res, 200, body, 'application/octet-stream');
    return true;
  }

  return false;
}

export function sharePointMock(backend: string): Plugin {
  return {
    name: 'sharepoint-mock',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        handle(req, res, backend).then((handled) => {
          if (!handled) {
            next();
          }
        }, next);
      });
      server.config.logger.info(`  SharePoint mock on: scenarios at ${ROOT}/`);
    },
  };
}
