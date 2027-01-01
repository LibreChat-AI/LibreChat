/**
 * HTTPS fixture standing in for `cdn.jsdelivr.net`, where the app loads its code editor from.
 *
 * `playwright.config.mock.ts` maps that host to this server in the browser, so the editor comes
 * from the installed `monaco-editor`. Whatever else is asked of the host gets a 404 that says why,
 * also in the `[WebServer]` output: a test only sees that the editor never appears.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { keepIdleConnections } = require('./keepalive');

const PORT = Number(process.env.E2E_EDITOR_PORT) || 8796;
const ORIGIN = 'https://cdn.jsdelivr.net';
const MANIFEST = require.resolve('monaco-editor/package.json');
const INSTALLED = require(MANIFEST).version;
const EDITOR_FILE = /^\/npm\/monaco-editor@([^/]+)\/(.+)$/;
const TYPES = { '.js': 'text/javascript', '.css': 'text/css' };

/** The installed file behind a path on the host, or why there is none. */
function find(pathname) {
  const [, version, name] = EDITOR_FILE.exec(pathname) ?? [];
  if (!name) {
    return { error: 'only the code editor is served here' };
  }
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
    const { file, error } = find(pathname);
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
