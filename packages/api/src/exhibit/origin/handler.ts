import { createHash } from 'node:crypto';
import type { RequestHandler, Response } from 'express';
import type { ViewGrant, ViewTokens } from './token';
import type { ArtifactOrigin } from './address';
import { contentTypeOf, filePolicy, viewPolicy, FRAME_SANDBOX } from './policy';

const PREFIX = '/exhibit/';
const ROUTE = /^\/exhibit\/([^/]+)\/(?:(view)|files\/(.+))$/;

export interface ServedFile {
  path: string;
  sha256: string;
}

export interface ServedVersion {
  entry: string;
  files: readonly ServedFile[];
}

export interface OriginHandlerDeps {
  origin: ArtifactOrigin;
  tokens: ViewTokens;
  /** Our own two scripts: one for the page around an artifact, one inside it. */
  scripts: { view: string; shim: string };
  /** A published version of an artifact that still exists, in the tenant of the grant. */
  loadVersion: (grant: ViewGrant) => Promise<ServedVersion | null>;
  loadContent: (grant: ViewGrant, file: ServedFile) => Promise<string | Buffer | null>;
  /** Called without address or content: the address is a credential. */
  onError: (error: unknown) => void;
}

interface Script {
  name: string;
  body: string;
}

const escapeAttribute = (value: string): string =>
  value.replace(/[&"<>]/g, (char) => `&#${char.charCodeAt(0)};`);

/** The hash in the address lets browsers keep a script forever and still get the next release. */
const addressed = (name: string, body: string): Script => ({
  name: `${name}-${createHash('sha256').update(body).digest('hex').slice(0, 16)}.js`,
  body,
});

function refuse(res: Response, status: 404 | 500): void {
  res.removeHeader('ETag');
  res.setHeader('Cache-Control', 'no-store');
  res
    .status(status)
    .type('text/plain')
    .send(status === 404 ? 'Not found' : 'Something went wrong');
}

const notFound = (res: Response): void => refuse(res, 404);

/**
 * Where the doctype ends, or 0 without one. Comments may stand before it. A loop and not one
 * expression: the text is not ours, and an expression would try every way to split comments.
 */
function skipDoctype(html: string): number {
  const space = /[\s\uFEFF]*/y;
  const doctype = /<!doctype[^>]*>/iy;
  let at = 0;
  for (;;) {
    space.lastIndex = at;
    at += space.exec(html)?.[0].length ?? 0;
    if (!html.startsWith('<!--', at)) {
      break;
    }
    /** `<!-->` is a whole comment, so the end may overlap the start. */
    const end = html.indexOf('-->', at + 2);
    if (end === -1) {
      return 0;
    }
    at = end + 3;
  }
  doctype.lastIndex = at;
  const match = doctype.exec(html);
  return match ? at + match[0].length : 0;
}

/** Ours has to run first, but anything before the doctype would change how the page is laid out. */
function injectShim(html: string, scriptUrl: string): string {
  const start = skipDoctype(html);
  return `${html.slice(0, start)}<script src="${scriptUrl}"></script>${html.slice(start)}`;
}

function decodePath(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Serves artifact content, and only that, on the artifact origin, and nothing of it anywhere
 * else. It belongs in front of cookies, sessions and body parsing: the signed address is the
 * only thing it looks at.
 */
export function createOriginHandler(deps: OriginHandlerDeps): RequestHandler {
  const { origin, tokens, loadVersion, loadContent, onError } = deps;
  const view = addressed('view', deps.scripts.view);
  const shim = addressed('shim', deps.scripts.shim);
  const scripts = new Map([view, shim].map(({ name, body }) => [PREFIX + name, body]));

  async function serve(path: string, host: string, res: Response): Promise<void> {
    const match = ROUTE.exec(path);
    const grant = match ? tokens.verify(match[1]) : undefined;
    if (!match || !grant || !origin.serves(host, grant.artifactId)) {
      return notFound(res);
    }
    const [, token, isView, rawPath] = match;
    const base = origin.of(grant.artifactId);
    const contentUrl = `${base}${PREFIX}${token}/files/`;
    const { ancestors } = origin;
    const version = await loadVersion(grant);
    if (!version) {
      return notFound(res);
    }

    if (isView) {
      const scriptUrl = `${base}${PREFIX}${view.name}`;
      const entry = version.entry.split('/').map(encodeURIComponent).join('/');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader('Content-Security-Policy', viewPolicy({ scriptUrl, contentUrl, ancestors }));
      res
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}</style></head>` +
            `<body><iframe sandbox="${FRAME_SANDBOX}" referrerpolicy="no-referrer"></iframe>` +
            `<script src="${scriptUrl}" data-src="${escapeAttribute(contentUrl + entry)}" data-hosts="${escapeAttribute(ancestors.join(' '))}"></script></body></html>`,
        );
      return;
    }

    const name = decodePath(rawPath);
    const file = version.files.find((candidate) => candidate.path === name);
    if (!file) {
      return notFound(res);
    }
    const type = contentTypeOf(file.path);
    const isPage = type.startsWith('text/html');
    const scriptUrl = `${base}${PREFIX}${shim.name}`;
    res.setHeader('Cache-Control', 'private, max-age=3600, immutable');
    res.setHeader('ETag', `"${file.sha256}${isPage ? `-${shim.name.slice(5, 21)}` : ''}"`);
    res.setHeader(
      'Content-Security-Policy',
      filePolicy({ scriptUrl, contentUrl, ancestors: [...ancestors, base] }),
    );
    if (res.req.fresh) {
      res.status(304).end();
      return;
    }
    const content = await loadContent(grant, file);
    if (content === null) {
      return notFound(res);
    }
    res.setHeader('Content-Type', type);
    res.send(Buffer.from(isPage ? injectShim(content.toString(), scriptUrl) : content));
  }

  return (req, res, next) => {
    const host = req.host;
    if (!origin.owns(host)) {
      if (req.path.startsWith(PREFIX)) {
        return notFound(res);
      }
      return next();
    }
    res.removeHeader('X-Frame-Options');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    /** The artifact has no origin of its own, so it needs this to read its own files. */
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    /**
     * Opened in a tab of its own, a page has no frame around it and could navigate anywhere.
     * `Vary` keeps a browser from answering the tab with what a frame has put in its cache.
     */
    res.vary('Sec-Fetch-Dest');
    const isTab = req.get('Sec-Fetch-Dest') === 'document';
    if ((req.method !== 'GET' && req.method !== 'HEAD') || isTab) {
      return notFound(res);
    }
    const script = scripts.get(req.path);
    if (script !== undefined) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.type('text/javascript').send(script);
      return;
    }
    serve(req.path, host, res).catch((error: unknown) => {
      onError(error);
      if (!res.headersSent) {
        refuse(res, 500);
      }
    });
  };
}
