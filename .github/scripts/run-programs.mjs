/**
 * Starts the program service the way the Compose files do and has it run programs for LibreChat's
 * own code, in LibreChat's container with its user, networks, volumes and variables.
 *
 * Usage: node .github/scripts/run-programs.mjs <image>
 * The data, logs and settings of the containers go to a temporary folder, not to the checkout.
 *
 * Before that it starts LibreChat with the Compose file of a release without the service, and updates
 * it to this one: nothing changes until `MCP_PROGRAMS` is set, except for what the log says.
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';

const image = process.argv[2];
if (!image) throw new Error('Say which image of LibreChat to run');
const root = fileURLToPath(new URL('../..', import.meta.url));
const scripts = join(root, '.github/scripts');
const probe = `${join(scripts, 'program-probe.mjs')}:/test/probe.mjs:ro`;

/** v0.9.0, the last release without the service. Named by its commit, because a copy of the
 * repository may not have the tag. */
const BEFORE = '1587bdc6226d5f812e98844c5f25fcec46e3d11a';

/** A server that ends at once and names a folder of LibreChat's container, and one that does not. */
const settings = `version: 1.3.21
mcpServers:
  needs-folder: { type: stdio, command: node, args: ['--version', /app/uploads], startup: false }
  needs-nothing: { type: stdio, command: node, args: ['--version'], startup: false }
`;

/** A folder with what the Compose files expect beside them. */
function createProject(file) {
  const project = mkdtempSync(join(tmpdir(), 'programs-'));
  const env = readFileSync(join(root, '.env.example'), 'utf8');
  const own = [`UID=${process.getuid()}`, `GID=${process.getgid()}`, 'MCP_PROGRAMS_KEEP_HOURS=0'];
  writeFileSync(join(project, '.env'), `${env}\n${own.join('\n')}\n`);
  writeFileSync(join(project, 'librechat.yaml'), settings);
  const api = { image };
  if (file === 'docker-compose.yml') {
    /** This file is for the image of `Dockerfile`, which has another folder and start command. */
    Object.assign(api, { working_dir: '/app', command: ['npm', 'run', 'backend'] });
    api.volumes = ['./librechat.yaml:/app/librechat.yaml:ro'];
  }
  const programs = {
    'mcp-programs-init': { image },
    'mcp-programs': { image, volumes: [probe] },
  };
  const write = (name, services) =>
    writeFileSync(join(project, name), JSON.stringify({ services }));
  write('before.json', { api });
  write('override.json', { api, ...programs });
  writeFileSync(join(project, 'before.yml'), read('git', 'show', `${BEFORE}:${file}`));
  /** Docker would create them for `root`, and the containers run as the user of this process. */
  for (const folder of ['data-node', 'images', 'uploads', 'logs']) {
    mkdirSync(join(project, folder));
    /** In `deploy-compose.yml` LibreChat has the user of its image. */
    chmodSync(join(project, folder), 0o777);
  }
  return project;
}

const options = { cwd: root, encoding: 'utf8' };
const run = (command, ...args) =>
  execFileSync(command, args, { ...options, stdio: ['ignore', 'inherit', 'inherit'] });
const read = (command, ...args) => execFileSync(command, args, options).trim();

const isReady =
  "fetch('http://127.0.0.1:3080/readyz',{signal:AbortSignal.timeout(4000)}).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))";

/** Starts what LibreChat needs here and waits for it. The answer is what it wrote to its log. */
async function startApp(compose) {
  run('docker', ...compose, 'up', '--detach', '--quiet-pull', '--no-deps', 'mongodb', 'api');
  for (let left = 60; ; left--) {
    try {
      read('docker', ...compose, 'exec', '-T', 'api', 'node', '-e', isReady);
      return read('docker', ...compose, 'logs', '--no-log-prefix', 'api');
    } catch (error) {
      if (left === 0) throw error;
      await setTimeout(2000);
    }
  }
}

/** An installation of the release before, updated without a decision about the programs. */
async function update(before, compose, project) {
  if ((await startApp(before)).includes('needs-folder" uses')) throw new Error('Too early');
  const mark = join(project, 'uploads', 'kept');
  writeFileSync(mark, '');
  const database = (...args) =>
    read('docker', ...compose, 'exec', '-T', 'mongodb', 'mongosh', '--quiet', 'LibreChat', ...args);
  database('--eval', "db.kept.insertOne({ _id: 'kept' })");

  const lines = (await startApp(compose))
    .split('\n')
    .filter((line) => /The program of "needs-\w+" uses/.test(line));
  console.log(lines.join('\n'));
  if (lines.length !== 1 || !lines[0].includes('"needs-folder" uses a folder of')) {
    throw new Error(`Expected one line about one server, there are ${lines.length}`);
  }
  if (database('--eval', 'db.kept.countDocuments()') !== '1') throw new Error('The data is gone');
  /** With everything that `docker compose up` starts, there is still no service. */
  run('docker', ...compose, 'up', '--detach', '--no-deps', 'mcp-programs-init', 'mcp-programs');
  const running = read('docker', ...compose, 'ps', '--all', '--services')
    .split('\n')
    .sort();
  if (running.join() !== 'api,mongodb') throw new Error(`Running: ${running.join()}`);
}

run('git', 'fetch', '--quiet', '--depth=1', 'origin', BEFORE);
for (const file of ['docker-compose.yml', 'deploy-compose.yml']) {
  console.log(`== ${file}`);
  const project = createProject(file);
  const common = ['compose', '-p', 'programs-check', '--project-directory', project];
  const inProject = (name) => ['-f', join(project, name)];
  const before = [...common, ...inProject('before.yml'), ...inProject('before.json')];
  const compose = [...common, '-f', join(root, file), ...inProject('override.json')];
  const docker = (...args) => run('docker', ...compose, ...args);
  const inService = (...args) =>
    read('docker', ...compose, 'exec', '-T', 'mcp-programs', ...args)
      .split('\n')
      .filter(Boolean);
  try {
    await update(before, compose, project);
    docker('stop', 'api');
    appendFileSync(join(project, '.env'), 'MCP_PROGRAMS=1\n');
    docker('up', '--detach', '--wait', '--quiet-pull', 'mongodb', 'mcp-programs');
    const format = '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}';
    const mongodb = read('docker', 'inspect', '-f', format, 'chat-mongodb');
    const mounts = ['-v', `${join(scripts, 'ask-programs.cjs')}:/test/ask.cjs:ro`];
    const ask = (round) =>
      docker(
        'run',
        '--rm',
        '--no-deps',
        '-T',
        ...mounts,
        '-e',
        `GROUP=${process.getgid()}`,
        'api',
        'node',
        '/test/ask.cjs',
        round,
        `${mongodb}:27017`,
      );
    ask('1');

    /** Whatever a program leaves behind ends with it. */
    const users = inService('sh', '-c', 'for p in /proc/[0-9]*; do stat -c %u $p; done');
    if (users.some((user) => Number(user) !== 0)) throw new Error('A program is still running');

    /** The folders of persons are gone after their time, here at once. The others stay. */
    docker('restart', 'mcp-programs');
    docker('up', '--detach', '--wait', 'mcp-programs');
    const folders = inService('ls', '/programs');
    if (folders.some((name) => name.startsWith('person-')) || folders.length !== 4) {
      throw new Error(`Other folders than expected: ${folders.join(', ')}`);
    }
    ask('2');
    run('docker', 'stats', '--no-stream', read('docker', ...compose, 'ps', '-q', 'mcp-programs'));
  } catch (error) {
    docker('ps', '--all');
    docker('logs', '--tail', '80', 'api', 'mcp-programs-init', 'mcp-programs');
    throw error;
  } finally {
    docker('down', '--volumes');
  }
}
