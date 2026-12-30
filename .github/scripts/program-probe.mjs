/** An MCP server that runs as a program and says what it can reach from where it runs. */
import { readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { request } from 'node:http';
import { connect } from 'node:net';

const attempt = (task) => {
  try {
    return task();
  } catch (error) {
    return error.code ?? error.name;
  }
};
/** What it can read of each other process: every one that is not its own should refuse. */
const others = () =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .filter((pid) => attempt(() => !!readFileSync(`/proc/${pid}/environ`)) === true)
    .map((pid) =>
      attempt(() => readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')),
    );
const reaches = ({ host, port }) =>
  new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 3000 });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => done('connected'));
    socket.once('timeout', () => done('timeout'));
    socket.once('error', (error) => done(error.code));
  });
const askService = (socketPath) =>
  new Promise((resolve) => {
    const path = '/api/agents/programs';
    request({ socketPath, path, method: 'POST' }, (answer) => resolve(answer.statusCode))
      .once('error', (error) => resolve(error.code))
      .end('{}');
  });

const tasks = {
  who: () => {
    const status = readFileSync('/proc/self/status', 'utf8');
    const line = (name) => new RegExp(`^${name}:\\s+(.*)$`, 'm').exec(status)[1];
    return {
      user: process.getuid(),
      groups: process.getgroups(),
      rights: line('CapPrm') + line('CapEff'),
      noNewRights: line('NoNewPrivs'),
      env: process.env,
      folder: process.cwd(),
    };
  },
  others,
  read: ({ paths }) =>
    paths.map((path) =>
      attempt(() => {
        readFileSync(path);
        return 'read';
      }),
    ),
  list: ({ path }) => attempt(() => readdirSync(path)),
  write: ({ path }) =>
    attempt(() => {
      writeFileSync(path, 'x');
      return 'written';
    }),
  link: ({ path }) => attempt(() => readlinkSync(path)),
  end: ({ pid }) =>
    attempt(() => {
      process.kill(pid, 'SIGTERM');
      return 'sent';
    }),
  connect: ({ targets }) => Promise.all(targets.map(reaches)),
  find: ({ names }) =>
    Promise.all(
      names.map((name) =>
        lookup(name).then(
          () => 'found',
          (error) => error.code,
        ),
      ),
    ),
  service: ({ path }) => askService(path),
  /** Leaves a process behind that does not end with it. */
  leave: () => {
    const child = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' });
    child.unref();
    return child.pid;
  },
};

const say = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    const { protocolVersion } = params;
    const serverInfo = { name: 'probe', version: '1' };
    say({ id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo } });
  }
  if (method === 'tools/list') {
    const inputSchema = { type: 'object' };
    say({ id, result: { tools: Object.keys(tasks).map((name) => ({ name, inputSchema })) } });
  }
  if (method !== 'tools/call') return;
  const text = JSON.stringify((await tasks[params.name](params.arguments ?? {})) ?? null);
  say({ id, result: { content: [{ type: 'text', text }] } });
});
