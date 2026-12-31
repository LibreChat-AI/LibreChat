import { createHash } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { ServedGrant, ViewTokens } from './token';
import type { ArtifactOrigin } from './address';
import type { ReaderBundle } from './reader';
import type { Shown } from './content';
import {
  connectionsWith,
  contentTypeOf,
  readerPolicy,
  checkPolicy,
  filePolicy,
  slotPolicy,
  viewPolicy,
  visualPolicy,
  FRAME_SANDBOX,
  CONNECTIONS,
  GUARD,
} from './policy';
import { contentOf, entryOf, isRead } from './content';

const PREFIX = '/exhibit/';
/** Kept, and asked for again at each use, so that a copy does not outlive the access to it. */
const CHECKED = 'private, no-cache';
/**
 * For pages. A proxy in front of LibreChat may write scripts of its own into HTML. The policy
 * blocks them or they fail in the sandbox, and either way the artifact is blamed for it.
 */
const CHECKED_PAGE = `${CHECKED}, no-transform`;
const IMMUTABLE = 'public, max-age=31536000, immutable';
const READER_PREFIX = `${PREFIX}reader/`;
const CHECK = /^\/exhibit\/check\/(open|closed)$/;
/** Our pages around an artifact or a visual, which are only ever opened by a frame. */
const FRAMED = /^\/exhibit\/(?:visual|[^/]+\/(?:view|embed\/[^/]+))$/;
const ROUTE = /^\/exhibit\/([^/]+)\/(?:(view|reader)|files\/(.+)|embed\/(\w+))$/;

/**
 * White behind the artifact, as in a browser tab. Without it the dark theme of LibreChat shows
 * through a page that sets no background, behind that page's black text.
 */
const FRAME_STYLE =
  'html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block}iframe{background:#fff}';
/** A visual stands in the text of a chat, so nothing is behind it. */
const VISUAL_STYLE =
  'html,body,iframe{margin:0;border:0;width:100%;height:100%;display:block;background:transparent}' +
  'body{overflow:hidden}';
/** And for what stands in the place of an artifact that is not shown. */
const SLOT_STYLE =
  `${FRAME_STYLE}iframe[hidden]{display:none}` +
  'p{box-sizing:border-box;margin:0;height:100%;padding:8px;display:grid;place-content:center;' +
  'gap:8px;text-align:center;font:14px/1.4 system-ui,sans-serif;color:#595959;background:#f4f4f4}' +
  'button{justify-self:center;min-height:32px;padding:4px 12px;font:inherit;color:inherit;' +
  'background:none;border:1px solid;border-radius:8px;cursor:pointer}' +
  '[data-theme=dark] p{color:#b4b4b4;background:#2f2f2f}';

export interface ServedFile {
  path: string;
  sha256: string;
}

export interface ServedVersion<File extends ServedFile = ServedFile> extends Shown {
  files: readonly File[];
  /** The artifacts that its page may show. Left out for one that is itself inside another. */
  embeds?: readonly { name: string; artifactId: string }[];
  /** Set for a live version, with the addresses that its page may ask to open. */
  live?: { links: readonly string[] };
}

export interface OriginHandlerDeps<File extends ServedFile = ServedFile> {
  origin: ArtifactOrigin;
  tokens: ViewTokens;
  /** Our own: for the page around an artifact, inside it, for the check of the browser, and for the
   *  page around a visual of a chat. */
  scripts: { view: string; shim: string; mark: string; check: string; visual: string };
  reader: ReaderBundle;
  /** The version, if it still exists and the person or link of the grant still opens it. */
  loadVersion: (grant: ServedGrant) => Promise<ServedVersion<File> | null>;
  loadContent: (grant: ServedGrant, file: File) => Promise<string | Buffer | null>;
  /** Called without address or content: the address is a credential. */
  onError: (error: unknown) => void;
}

interface Script {
  name: string;
  body: string;
}

const digest = (body: string): string =>
  createHash('sha256').update(body).digest('hex').slice(0, 16);

const GUARD_HASH = digest(GUARD);

const escapeAttribute = (value: string): string =>
  value.replace(/[&"<>]/g, (char) => `&#${char.charCodeAt(0)};`);

/** The hash in the address lets browsers keep a script forever and still get the next release. */
const addressed = (name: string, body: string): Script => ({
  name: `${name}-${digest(body)}.js`,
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
function injectShim(
  html: string,
  { shimUrl, markUrl }: { shimUrl: string; markUrl: string },
  { live, embeds }: Pick<ServedVersion, 'live' | 'embeds'>,
): string {
  const names = embeds?.map(({ name }) => name).join(' ');
  const start = skipDoctype(html);
  const tag = `<script src="${shimUrl}" data-mark="${markUrl}"${live ? ' data-live' : ''}${names ? ` data-embeds="${names}"` : ''}></script>`;
  return html.slice(0, start) + tag + html.slice(start);
}

const STANDALONE = new Set(['document', 'object', 'embed']);

/**
 * Whether a request does not come from LibreChat's frame. A page opened in a tab of its own has no
 * frame around it and could navigate anywhere. The check of the grant is what protects the
 * content; this only makes a copied address useless in a browser.
 *
 * `Sec-Fetch-Site` would not help: the artifact has no origin, so its own requests count as
 * cross-site, like those of any other page.
 */
function isOutside(req: Request, isSecure: boolean): boolean {
  /** A sandboxed page sends `null`. Another site that reads the address sends its own origin. */
  if ((req.get('Origin') ?? 'null') !== 'null') {
    return true;
  }
  const dest = req.get('Sec-Fetch-Dest');
  if (dest === undefined) {
    /** Browsers leave it out on plain http. On https all that can run LibreChat send it. */
    return isSecure;
  }
  return STANDALONE.has(dest) || (FRAMED.test(req.path) && dest !== 'iframe');
}

function decodePath(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Keeps the artifact address closed when there is nothing to serve from it. Otherwise LibreChat
 * itself would answer there.
 */
export function createClosedOrigin(origin: ArtifactOrigin): RequestHandler {
  return (req, res, next) => (origin.owns(req.host) ? notFound(res) : next());
}

/**
 * Serves artifact content, and only that, on the artifact origin, and nothing of it anywhere
 * else. It belongs in front of cookies, sessions and body parsing: who asks is in the signed
 * address, and nowhere else.
 */
export function createOriginHandler<File extends ServedFile = ServedFile>(
  deps: OriginHandlerDeps<File>,
): RequestHandler {
  const { origin, tokens, reader, loadVersion, loadContent, onError } = deps;
  const view = addressed('view', deps.scripts.view);
  const shim = addressed('shim', deps.scripts.shim);
  /** `shim` loads it when somebody draws on the page. */
  const mark = addressed('mark', deps.scripts.mark);
  const check = addressed('check', deps.scripts.check);
  const visual = addressed('visual', deps.scripts.visual);
  const pageHash = digest(shim.name + mark.name);
  const scripts = new Map(
    [view, shim, mark, check, visual].map(({ name, body }) => [PREFIX + name, body]),
  );

  /**
   * One of two pages that try the same request, with and without the header that a live page
   * depends on. Neither has anything to do with an artifact or a person.
   */
  function serveCheck(isClosed: boolean, host: string, res: Response): void {
    const scriptUrl = `${origin.isSecure ? 'https' : 'http'}://${host}${PREFIX}${check.name}`;
    const { ancestors } = origin;
    if (!isClosed) {
      res.removeHeader('Connection-Allowlist');
    }
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Content-Security-Policy', checkPolicy({ scriptUrl, ancestors }));
    res
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><script src="${escapeAttribute(scriptUrl)}" data-hosts="${escapeAttribute(ancestors.join(' '))}"></script>`,
      );
  }

  /**
   * The page around a visual of a chat. It is the same for everybody and says nothing about the chat
   * or the person: LibreChat hands the visual over in the browser, and it is stored nowhere.
   */
  function serveVisual(host: string, res: Response): void {
    const scriptUrl = `${origin.isSecure ? 'https' : 'http'}://${host}${PREFIX}${visual.name}`;
    const { ancestors } = origin;
    res.setHeader('Cache-Control', CHECKED_PAGE);
    res.setHeader('Content-Security-Policy', visualPolicy({ scriptUrl, ancestors }));
    res
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html><head><meta charset="utf-8"><style>${VISUAL_STYLE}</style></head><body><script src="${escapeAttribute(scriptUrl)}" data-guard="${escapeAttribute(GUARD)}" data-hosts="${escapeAttribute(ancestors.join(' '))}"></script></body></html>`,
      );
  }

  /**
   * A place of an artifact whose address does not work any more. The browser loads places late, and
   * then this is the first of the page to notice. It says so, and offers to load everything again.
   */
  function serveLost(host: string, res: Response): void {
    const scriptUrl = `${origin.isSecure ? 'https' : 'http'}://${host}${PREFIX}${view.name}`;
    const hosts = escapeAttribute(origin.ancestors.join(' '));
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('Content-Security-Policy', slotPolicy({ scriptUrl, frameUrl: "'none'" }));
    res
      .status(404)
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html><head><meta charset="utf-8"><style>${SLOT_STYLE}</style></head><body>` +
          `<script src="${escapeAttribute(scriptUrl)}" data-lost data-hosts="${hosts}"></script></body></html>`,
      );
  }

  async function serve(path: string, host: string, res: Response): Promise<void> {
    const match = ROUTE.exec(path);
    const grant = match ? tokens.verify(match[1]) : undefined;
    if (match?.[4] !== undefined && !grant) {
      return serveLost(host, res);
    }
    if (!match || !grant || !origin.serves(host, grant.artifactId)) {
      return notFound(res);
    }
    const [, token, page, rawPath, slot] = match;
    const isInner = 'slot' in grant;
    /** Our pages around an artifact are for the outermost one. This is what ends the nesting. */
    if (isInner && (page === 'view' || slot !== undefined)) {
      return notFound(res);
    }
    const base = origin.of(grant.artifactId);
    const signedUrl = `${base}${PREFIX}${token}/`;
    const contentUrl = `${signedUrl}files/`;
    const { ancestors } = origin;
    const version = await loadVersion(grant);
    if (!version) {
      return slot === undefined ? notFound(res) : serveLost(host, res);
    }

    const shimUrl = `${base}${PREFIX}${shim.name}`;
    const markUrl = `${base}${PREFIX}${mark.name}`;
    const scriptUrls = `${shimUrl} ${markUrl}`;
    const scriptUrl = `${base}${PREFIX}${view.name}`;
    const hosts = escapeAttribute(ancestors.join(' '));
    if (slot !== undefined) {
      const shown = version.embeds?.find(({ name }) => name === slot);
      const ticket = tokens.signTicket(token, slot);
      if (isInner || !shown || !ticket) {
        return notFound(res);
      }
      const inner = origin.of(shown.artifactId);
      if (inner !== base) {
        res.setHeader('Connection-Allowlist', connectionsWith(inner));
      }
      res.setHeader('Cache-Control', CHECKED_PAGE);
      res.setHeader('Content-Security-Policy', slotPolicy({ scriptUrl, frameUrl: inner + PREFIX }));
      res
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><head><meta charset="utf-8"><style>${SLOT_STYLE}</style></head><body>` +
            `<script src="${scriptUrl}" data-ticket="${ticket}" data-sandbox="${FRAME_SANDBOX}" data-hosts="${hosts}"></script></body></html>`,
        );
      return;
    }

    if (page === 'view') {
      const { url, scope, isPlain } = contentOf(signedUrl, version);
      const links = version.live
        ? ` data-links="${escapeAttribute(JSON.stringify(version.live.links))}"`
        : '';
      res.setHeader('Cache-Control', CHECKED_PAGE);
      res.setHeader(
        'Content-Security-Policy',
        viewPolicy({ scriptUrl, frameUrl: scope, ancestors }),
      );
      res
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><head><meta charset="utf-8"><style>${FRAME_STYLE}</style></head>` +
            `<body><iframe sandbox="${FRAME_SANDBOX}" referrerpolicy="no-referrer"></iframe>` +
            `<script src="${scriptUrl}" data-src="${escapeAttribute(url)}" data-hosts="${hosts}"${isPlain ? ' data-plain' : ''}${links}></script></body></html>`,
        );
      return;
    }

    /** Whoever shows this one inside itself has no origin to name. */
    const framed = isInner ? {} : { ancestors: [...ancestors, base] };
    if (page === 'reader') {
      if (!isRead(version)) {
        return notFound(res);
      }
      const bundleUrl = base + READER_PREFIX;
      const styles = reader.styles.map(
        (name) => `<link rel="stylesheet" href="${bundleUrl}${name}">`,
      );
      res.setHeader('Cache-Control', CHECKED_PAGE);
      res.setHeader(
        'Content-Security-Policy',
        readerPolicy({
          bundleUrl,
          contentUrl,
          scriptUrl: scriptUrls,
          ...framed,
        }),
      );
      res
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><head><meta charset="utf-8"><script src="${shimUrl}" data-mark="${markUrl}"></script>${styles.join('')}</head>` +
            `<body><main id="reader" data-kind="${version.kind}" data-src="${escapeAttribute(entryOf(signedUrl, version))}" data-files="${escapeAttribute(contentUrl)}"></main>` +
            `<script type="module" crossorigin src="${bundleUrl}${reader.entry}"></script></body></html>`,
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
    const isLive = version.live !== undefined;
    const isGuarded = isLive && type.startsWith('text/javascript');
    /** What is added to a file is a part of what the browser may keep. */
    const added = isPage ? pageHash : isGuarded && GUARD_HASH;
    res.setHeader('Cache-Control', isPage ? CHECKED_PAGE : CHECKED);
    res.setHeader('ETag', `"${file.sha256}${added ? `-${added}` : ''}"`);
    res.setHeader(
      'Content-Security-Policy',
      filePolicy({
        ...framed,
        isLive,
        contentUrl,
        scriptUrl: scriptUrls,
        ...(version.embeds && { slotsUrl: `${signedUrl}embed/` }),
      }),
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
    if (isGuarded) {
      res.send(Buffer.concat([Buffer.from(GUARD), Buffer.from(content)]));
      return;
    }
    res.send(
      Buffer.from(isPage ? injectShim(content.toString(), { shimUrl, markUrl }, version) : content),
    );
  }

  async function serveBundle(name: string, res: Response): Promise<void> {
    const packed = res.req.acceptsEncodings('gzip') ? await reader.read(`${name}.gz`) : undefined;
    const body = packed ?? (await reader.read(name));
    if (!body) {
      return notFound(res);
    }
    res.vary('Accept-Encoding');
    if (packed) {
      res.setHeader('Content-Encoding', 'gzip');
    }
    res.setHeader('Cache-Control', IMMUTABLE);
    res.setHeader('Content-Type', contentTypeOf(name));
    res.send(body);
  }

  return (req, res, next) => {
    const host = req.host;
    if (!origin.owns(host)) {
      if (req.path.startsWith(PREFIX)) {
        /** The check of a browser asks here, from the artifact origin, and any answer will do. */
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        return notFound(res);
      }
      return next();
    }
    res.removeHeader('X-Frame-Options');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('Connection-Allowlist', CONNECTIONS);
    /** The artifact has no origin of its own, so it needs this to read its own files. */
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    /** Keeps a browser from answering a tab with what a frame has put in its cache. */
    res.vary('Sec-Fetch-Dest, Origin');
    if ((req.method !== 'GET' && req.method !== 'HEAD') || isOutside(req, origin.isSecure)) {
      return notFound(res);
    }
    const script = scripts.get(req.path);
    if (script !== undefined) {
      res.setHeader('Cache-Control', IMMUTABLE);
      res.type('text/javascript').send(script);
      return;
    }
    if (req.path === `${PREFIX}visual`) {
      serveVisual(host, res);
      return;
    }
    const checked = CHECK.exec(req.path);
    if (checked) {
      serveCheck(checked[1] === 'closed', host, res);
      return;
    }
    const serving = req.path.startsWith(READER_PREFIX)
      ? serveBundle(req.path.slice(READER_PREFIX.length), res)
      : serve(req.path, host, res);
    serving.catch((error: unknown) => {
      onError(error);
      if (!res.headersSent) {
        refuse(res, 500);
      }
    });
  };
}
