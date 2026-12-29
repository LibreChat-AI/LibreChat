/**
 * Starts the program service the way the Compose files do and has it run programs for LibreChat's
 * own code, in LibreChat's container with its user, networks, volumes and variables.
 *
 * Usage: node .github/scripts/run-programs.mjs <image>
 * The data, logs and settings of the containers go to a temporary folder, not to the checkout.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const image = process.argv[2];
if (!image) throw new Error('Say which image of LibreChat to run');
const root = fileURLToPath(new URL('../..', import.meta.url));
const scripts = join(root, '.github/scripts');
const probe = `${join(scripts, 'program-probe.mjs')}:/test/probe.mjs:ro`;

const services = {
  api: { image },
  'mcp-programs-init': { image },
  'mcp-programs': { image, volumes: [probe] },
};

/** A folder with what the Compose files expect beside them. */
function createProject() {
  const project = mkdtempSync(join(tmpdir(), 'programs-'));
  const env = readFileSync(join(root, '.env.example'), 'utf8');
  const own = [`UID=${process.getuid()}`, `GID=${process.getgid()}`, 'MCP_PROGRAMS=1'];
  writeFileSync(join(project, '.env'), `${env}\n${own.join('\n')}\nMCP_PROGRAMS_KEEP_HOURS=0\n`);
  writeFileSync(join(project, 'librechat.yaml'), 'version: 1.2.8\n');
  writeFileSync(join(project, 'override.json'), JSON.stringify({ services }));
  /** Docker would create them for `root`, and the containers run as the user of this process. */
  for (const folder of ['data-node', 'images', 'uploads', 'logs']) mkdirSync(join(project, folder));
  return project;
}

const options = { cwd: root, encoding: 'utf8' };
const run = (command, ...args) =>
  execFileSync(command, args, { ...options, stdio: ['ignore', 'inherit', 'inherit'] });
const read = (command, ...args) => execFileSync(command, args, options).trim();

for (const file of ['docker-compose.yml', 'deploy-compose.yml']) {
  console.log(`== ${file}`);
  const project = createProject();
  const files = ['-f', join(root, file), '-f', join(project, 'override.json')];
  const compose = ['compose', '-p', 'programs-check', '--project-directory', project, ...files];
  const docker = (...args) => run('docker', ...compose, ...args);
  const inService = (...args) =>
    read('docker', ...compose, 'exec', '-T', 'mcp-programs', ...args)
      .split('\n')
      .filter(Boolean);
  try {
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
    docker('logs', 'mcp-programs-init', 'mcp-programs');
    throw error;
  } finally {
    docker('down', '--volumes');
  }
}
