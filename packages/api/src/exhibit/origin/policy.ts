import path from 'node:path';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.mmd': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

/** Decided by the name alone. Content never chooses how a browser reads it. */
export const contentTypeOf = (file: string): string =>
  CONTENT_TYPES[path.posix.extname(file).toLowerCase()] ?? 'application/octet-stream';

/** What the frame around an artifact may do, and what the artifact itself gets. */
export const FRAME_SANDBOX = 'allow-scripts allow-forms';

/**
 * Value of `Connection-Allowlist`: an artifact page connects to the origin that served it, and opens
 * no peer connections. Browsers that do not know the header ignore it.
 */
export const CONNECTIONS = '(response-origin)';

/**
 * The same for the page of a place inside an artifact, which loads from one more host: that of the
 * artifact in this place. The version says which one that is, so the page around it, which cannot
 * change this header, has no choice in it and gets no other connection.
 */
export const connectionsWith = (origin: string): string => `(response-origin "${origin}")`;

/**
 * Stands on the first line of every script file of a live version: its page has no peer
 * connections. The file cannot undo it: `this` is no name that it could declare itself. `with`
 * makes a browser refuse the file as a module, where `this` would be missing.
 */
export const GUARD: string = [
  'with({}){}',
  ...['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection'].map(
    (name) => `delete this.${name};`,
  ),
].join('');

const serialize = (directives: Readonly<Record<string, string>>): string =>
  Object.entries(directives)
    .map(([name, value]) => `${name} ${value}`)
    .join('; ');

/**
 * Policy of our own page around the artifact. A page can always navigate its own frame, and no
 * policy of that page prevents it; only the `frame-src` of the page around it does. That is
 * the reason this page exists.
 */
export const viewPolicy = (params: {
  scriptUrl: string;
  /** What the frame may show: one page, or with a slash at the end all files below it. */
  frameUrl: string;
  ancestors: readonly string[];
}): string =>
  serialize({
    'default-src': "'none'",
    'script-src': params.scriptUrl,
    'style-src': "'unsafe-inline'",
    'frame-src': params.frameUrl,
    'base-uri': "'none'",
    'form-action': "'none'",
    'frame-ancestors': params.ancestors.join(' '),
  });

/**
 * Policy of our page around a visual that a model wrote into a chat. The visual is a document inside
 * this page, so it gets the same rules: it loads nothing. The page then allows only the scripts
 * that stand in the text of the visual, each by its hash.
 */
export const visualPolicy = (params: { scriptUrl: string; ancestors: readonly string[] }): string =>
  serialize({
    'default-src': "'none'",
    'script-src': `${params.scriptUrl} 'unsafe-inline'`,
    'style-src': "'unsafe-inline'",
    'img-src': 'data: blob:',
    'font-src': 'data:',
    'frame-src': "'none'",
    'base-uri': "'none'",
    'form-action': "'none'",
    'frame-ancestors': params.ancestors.join(' '),
  });

/**
 * Policy of our page in a place inside an artifact. That page narrows `frame-src` further, to one
 * version, before it shows anything. Its parent is the artifact, which has no origin that
 * `frame-ancestors` could name, so there is none. `sandbox` holds where it is opened elsewhere.
 */
export const slotPolicy = (params: { scriptUrl: string; frameUrl: string }): string =>
  serialize({
    sandbox: FRAME_SANDBOX,
    'default-src': "'none'",
    'script-src': params.scriptUrl,
    'style-src': "'unsafe-inline'",
    'frame-src': params.frameUrl,
    'base-uri': "'none'",
    'form-action': "'none'",
  });

/** Left out inside another artifact, for the reason that `slotPolicy` gives. */
const framedBy = (ancestors?: readonly string[]): Record<string, string> =>
  ancestors ? { 'frame-ancestors': ancestors.join(' ') } : {};

/**
 * Policy of artifact files. The artifact reaches its own files and nothing else. Addresses are
 * spelled out because browsers have disagreed on what `'self'` means in a sandbox without an
 * origin. `sandbox` is repeated here so that it also holds outside of our frame.
 *
 * A live page runs only its script files, all of which begin with `GUARD`. A worker can still be
 * made from text: it has no peer connections, and this policy holds in it as well.
 */
export const filePolicy = (params: {
  scriptUrl: string;
  contentUrl: string;
  /** Below this are our pages for the artifacts that it shows. Without it, it shows none. */
  slotsUrl?: string;
  ancestors?: readonly string[];
  isLive: boolean;
}): string => {
  const { scriptUrl, contentUrl, slotsUrl = "'none'", ancestors, isLive } = params;
  return serialize({
    sandbox: FRAME_SANDBOX,
    'default-src': "'none'",
    'script-src': `${contentUrl} ${scriptUrl}${isLive ? '' : " 'unsafe-inline' blob:"}`,
    'style-src': `${contentUrl} 'unsafe-inline'`,
    'img-src': `${contentUrl} data: blob:`,
    'font-src': `${contentUrl} data:`,
    'media-src': `${contentUrl} data: blob:`,
    'connect-src': contentUrl,
    'worker-src': 'blob:',
    'frame-src': slotsUrl,
    'object-src': "'none'",
    'base-uri': "'none'",
    'form-action': "'none'",
    ...framedBy(ancestors),
  });
};

/**
 * Policy of our own page that finds out whether a browser keeps to `CONNECTIONS`. It asks LibreChat
 * itself, so the policy lets it through and only that header can hold it back.
 */
export const checkPolicy = (params: { scriptUrl: string; ancestors: readonly string[] }): string =>
  serialize({
    'default-src': "'none'",
    'script-src': params.scriptUrl,
    'connect-src': params.ancestors.join(' '),
    'base-uri': "'none'",
    'form-action': "'none'",
    'frame-ancestors': params.ancestors.join(' '),
  });

/**
 * Policy of the reader. Its scripts are ours alone: whatever a document or a diagram contains, no
 * inline script runs, and the only data in reach are the artifact's own files.
 */
export const readerPolicy = (params: {
  scriptUrl: string;
  bundleUrl: string;
  contentUrl: string;
  ancestors?: readonly string[];
}): string => {
  const { scriptUrl, bundleUrl, contentUrl, ancestors } = params;
  return serialize({
    sandbox: FRAME_SANDBOX,
    'default-src': "'none'",
    'script-src': `${bundleUrl} ${scriptUrl}`,
    'style-src': `${bundleUrl} 'unsafe-inline'`,
    'img-src': contentUrl,
    'font-src': bundleUrl,
    'connect-src': contentUrl,
    'base-uri': "'none'",
    'form-action': "'none'",
    ...framedBy(ancestors),
  });
};
