import http from 'node:http';
import { once } from 'node:events';
import { at } from './json.mts';

const STATUS = /^\/v1\/bridge\/workers\/([^/]+)\/status$/;

/** The service that connects a person's computer, and that computer. It notes what it is asked. */
export class Machine {
  /** The commands that ran, oldest first. */
  commands: unknown[] = [];

  private readonly server = http.createServer(async (req, res) => {
    const reply = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let sent = '';
    for await (const chunk of req) sent += chunk;
    const path = req.url ?? '';
    const workerId = STATUS.exec(path)?.[1];
    if (workerId) {
      const workspaces = [
        { id: 'app', name: 'app', environment: { fingerprint: 'a'.repeat(64), actions: [] } },
      ];
      const operations = ['read_file', 'search_text', 'list_files', 'execute_command'];
      reply({
        protocolVersion: 1,
        workerId,
        online: true,
        ready: true,
        leaseExpiresInMs: 30_000,
        capabilities: {
          statefulWorkspace: true,
          sandboxProfile: 'nsjail',
          runtimes: ['bash'],
          workspaceTools: { protocolVersion: 1, operations, workspaces },
        },
      });
      return;
    }
    const body: unknown = sent ? JSON.parse(sent) : {};
    if (path !== '/v1/workspace-tools/execute' || at(body, 'operation') !== 'execute_command') {
      reply({ error: 'not found' }, 404);
      return;
    }
    this.commands.push(at(body, 'command'));
    reply({
      protocolVersion: 1,
      operation: 'execute_command',
      workspaceId: at(body, 'workspaceId'),
      exitCode: 0,
      stdout: 'It ran',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
  });

  /** Returns the address the app reaches it at. */
  async start(): Promise<string> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('It has no port');
    return `http://127.0.0.1:${address.port}/v1`;
  }

  async stop(): Promise<void> {
    if (!this.server.listening) return;
    this.server.closeAllConnections();
    this.server.close();
    await once(this.server, 'close');
  }
}
