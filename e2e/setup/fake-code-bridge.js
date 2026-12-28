/** A code service with one attached machine, which has one git workspace. */
const http = require('http');

const PORT = Number(process.env.E2E_FAKE_BRIDGE_PORT || 8795);
const GIT_HOST = `https://localhost:${process.env.E2E_GIT_HOST_PORT || 8793}`;
/** The fake git host has an open pull request for this branch. */
const REPO = 'e2e-org/e2e-app';
const BRANCH = 'feat/enterprise-header';

function answer(url, body) {
  if (url.pathname === '/health') return { ok: true };
  const worker = /^\/v1\/bridge\/workers\/([^/]+)\/status$/.exec(url.pathname)?.[1];
  if (worker) {
    return {
      protocolVersion: 1,
      workerId: decodeURIComponent(worker),
      online: true,
      ready: true,
      leaseExpiresInMs: 30_000,
      capabilities: {
        statefulWorkspace: true,
        sandboxProfile: 'nsjail',
        runtimes: ['bash', 'node'],
        workspaceTools: {
          protocolVersion: 1,
          operations: [
            'read_file',
            'search_text',
            'list_files',
            'write_file',
            'edit_file',
            'execute_command',
          ],
          workspaces: [
            {
              id: 'app',
              name: 'app',
              environment: {
                fingerprint: 'a'.repeat(64),
                repo: REPO,
                ref: 'main',
                actions: [],
              },
            },
          ],
        },
      },
    };
  }
  if (url.pathname === '/v1/workspace-tools/execute' && body?.operation === 'execute_command') {
    return {
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: body.workspaceId,
      exitCode: 0,
      stdout: `${GIT_HOST}/${REPO}/pull/7\n`,
      stderr: '',
      truncated: false,
      timedOut: false,
      laneGit: { branch: BRANCH, head: 'a'.repeat(40) },
    };
  }
}

http
  .createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    const result = answer(new URL(req.url, 'http://localhost'), raw ? JSON.parse(raw) : undefined);
    res.writeHead(result ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result ?? { error: 'not found' }));
  })
  .listen(PORT, '127.0.0.1', () => console.log(`[fake-code-bridge] listening on ${PORT}`));
