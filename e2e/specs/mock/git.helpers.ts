const PORT = process.env.E2E_GIT_HOST_PORT || '8793';

/** The fake git host (`e2e/setup/fake-git-host-server.js`) as the app knows it: its config,
 *  payloads and links. */
export const GIT_HOST = `localhost:${PORT}`;

/**
 * The same host for requests a spec sends from Node. Node.js 24.24.0 fails a request with
 * `socket hang up` when unread bytes wait on its new socket (nodejs/node#68144). Playwright
 * connects to a host name itself and hands the socket over once TCP is up, so a worker that
 * stalls there finds the TLS reply waiting. For an IP address it hands the socket over before it
 * connects, when nothing can have arrived.
 */
export const GIT_HOST_URL = `https://127.0.0.1:${PORT}`;
