/**
 * HTTPS fixture standing in for `cdn.jsdelivr.net`, where the app loads its code editor from.
 *
 * `playwright.config.mock.ts` maps that host to this server in the browser, so the editor comes
 * from the installed `monaco-editor`. An editor file it does not have gets a 404 that says why, also
 * in the `[WebServer]` output: a test only sees that the editor never appears. Everything else,
 * such as the React of an artifact preview, comes from the real host.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { keepIdleConnections } = require('./keepalive');

const PORT = Number(process.env.E2E_EDITOR_PORT) || 8796;
const ORIGIN = 'https://cdn.jsdelivr.net';
const UPSTREAM = process.env.E2E_EDITOR_UPSTREAM || ORIGIN;
/** Not `alt-svc` or `strict-transport-security`: they would lead the browser past this server. */
const PASSED_HEADERS = /^(?:content-|access-control-|cross-origin-|location$)/;
const MANIFEST = require.resolve('monaco-editor/package.json');
const INSTALLED = require(MANIFEST).version;
const EDITOR_FILE = /^\/npm\/monaco-editor(?:@([^/]+))?\/(.+)$/;
const TYPES = { '.js': 'text/javascript', '.css': 'text/css' };

/** The installed file of the editor, or why there is none. */
function find(version = 'latest', name) {
  /** Tests on another version would pass on an editor nobody gets. */
  if (version !== INSTALLED) {
    return { error: `monaco-editor ${INSTALLED} is installed, not ${version}` };
  }
  const file = path.join(path.dirname(MANIFEST), name);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    return { error: `monaco-editor ${INSTALLED} has no such file` };
  }
  return { file };
}

/** Answers from the real host, whose name only the browser resolves to this server. */
function forward(req, res) {
  const target = new URL(`${UPSTREAM}${req.url}`);
  const fail = (error) => {
    /** The page left first, or got half a file: neither can be answered any more. */
    if (res.destroyed || res.headersSent) {
      res.destroy();
      return;
    }
    console.error(`[fake-editor] ${ORIGIN}${req.url} got no answer: ${error.message}`);
    res.writeHead(502, { 'Access-Control-Allow-Origin': '*' }).end();
  };
  const headers = { ...req.headers, host: target.host };
  const upstream = https.request(target, { method: req.method, headers, timeout: 10_000 });
  upstream.on('response', (answer) => {
    const passed = Object.entries(answer.headers).filter(([name]) => PASSED_HEADERS.test(name));
    res.writeHead(answer.statusCode, Object.fromEntries(passed));
    answer.on('error', fail).pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
  upstream.on('error', fail);
  req.pipe(upstream);
}

const server = https.createServer(
  {
    key: fs.readFileSync(process.env.E2E_GIT_HOST_KEY),
    cert: fs.readFileSync(process.env.E2E_GIT_HOST_CERT),
  },
  (req, res) => {
    const { pathname } = new URL(req.url ?? '/', ORIGIN);
    if (pathname === '/') {
      res.writeHead(200).end();
      return;
    }
    const editor = EDITOR_FILE.exec(pathname);
    if (!editor) {
      forward(req, res);
      return;
    }
    const { file, error } = find(editor[1], editor[2]);
    if (error) {
      const message = `${ORIGIN}${pathname} refused: ${error}`;
      console.error(`[fake-editor] ${message}`);
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end(message);
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(file).pipe(res);
  },
);

keepIdleConnections(server);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[fake-editor] serving monaco-editor ${INSTALLED} on https://127.0.0.1:${PORT}`);
});
