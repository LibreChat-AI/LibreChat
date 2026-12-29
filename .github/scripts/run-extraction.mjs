/**
 * Starts the document service the way the Compose files and the chart do and has it read a file.
 * LibreChat's container keeps its user, networks, volumes and variables, and gets a plain Node image.
 *
 * Usage: node .github/scripts/run-extraction.mjs compose|chart
 * `compose` writes .env and librechat.yaml into the checkout. `chart` needs a cluster for kubectl.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const NODE = 'docker.io/library/node:24.24.0-alpine';
const HEALTH = ['/opt/extraction/native/gateway', 'node', 'dist/health.js'];
const root = fileURLToPath(new URL('../..', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'extraction-run-'));
const ask = join(root, '.github/scripts/ask-extraction.mjs');
const sample = join(root, 'packages/api/src/files/documents/sample.docx');

const run = (command, ...args) =>
  execFileSync(command, args, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] });
const kubectl = (...args) => run('kubectl', ...args);

/** Both files one after the other, on the same volumes: the second start finds the token of the first. */
function compose() {
  const env = readFileSync(join(root, '.env.example'), 'utf8');
  writeFileSync(join(root, '.env'), `${env}\nUID=${process.getuid()}\nGID=${process.getgid()}\n`);
  writeFileSync(join(root, 'librechat.yaml'), 'version: 1.2.8\n');
  const override = join(fixture, 'override.yml');
  writeFileSync(override, yaml.dump({ services: { api: { image: NODE } } }));

  for (const file of ['docker-compose.yml', 'deploy-compose.yml']) {
    console.log(`== ${file}`);
    const docker = (...args) => run('docker', 'compose', '-f', file, '-f', override, ...args);
    try {
      docker('up', '--detach', '--wait', '--quiet-pull', 'extraction');
      const mounts = ['-v', `${ask}:/test/ask.mjs:ro`, '-v', `${sample}:/test/sample.docx:ro`];
      docker('run', '--rm', '--no-deps', '-T', ...mounts, 'api', 'node', '/test/ask.mjs');
    } catch (error) {
      docker('logs', 'extraction-init', 'extraction');
      throw error;
    }
    docker('down');
  }
}

function render() {
  const chart = join(fixture, 'chart');
  cpSync(join(root, 'helm/librechat'), chart, { recursive: true });
  const manifest = yaml.load(readFileSync(join(chart, 'Chart.yaml'), 'utf8'));
  delete manifest.dependencies;
  writeFileSync(join(chart, 'Chart.yaml'), yaml.dump(manifest));
  const off = ['mongodb', 'meilisearch', 'redis', 'librechat-rag-api'];
  const flags = off.flatMap((name) => ['--set', `${name}.enabled=false`]);
  const text = execFileSync('helm', ['template', 'fixture', chart, ...flags], { encoding: 'utf8' });
  return yaml.loadAll(text).filter(Boolean);
}

/** LibreChat's pod with everything that belongs to the service, and nothing else. */
function chart() {
  const name = 'fixture-librechat';
  const docs = render();
  const find = (kind, wanted) =>
    docs.find((doc) => doc.kind === kind && doc.metadata.name === wanted);
  const pod = find('Deployment', name).spec.template.spec;
  const client = pod.containers.find((container) => container.name === name);
  const variables = Object.entries(find('ConfigMap', `${name}-configenv`).data);
  const isOurs = ({ name: volume }) => volume.startsWith('extraction-');

  const spec = {
    securityContext: pod.securityContext,
    initContainers: pod.initContainers,
    containers: [
      {
        name: 'client',
        image: NODE,
        command: ['sleep', 'infinity'],
        securityContext: client.securityContext,
        env: variables
          .filter(([key]) => key.startsWith('EXTRACTION_'))
          .map(([key, value]) => ({ name: key, value })),
        volumeMounts: [...client.volumeMounts.filter(isOurs), { name: 'test', mountPath: '/test' }],
      },
      pod.containers.find((container) => container.name === 'extraction'),
    ],
    volumes: [...pod.volumes.filter(isOurs), { name: 'test', configMap: { name: 'test' } }],
  };
  const file = join(fixture, 'pod.yaml');
  writeFileSync(
    file,
    yaml.dump({ apiVersion: 'v1', kind: 'Pod', metadata: { name: 'documents' }, spec }),
  );
  kubectl('create', 'configmap', 'test', `--from-file=ask.mjs=${ask}`, `--from-file=${sample}`);
  kubectl('apply', '-f', file);
  try {
    kubectl('wait', '--for=condition=Ready', '--timeout=180s', 'pod/documents');
    kubectl('exec', 'documents', '-c', 'client', '--', 'node', '/test/ask.mjs');
    kubectl('exec', 'documents', '-c', 'extraction', '--', ...HEALTH);
  } catch (error) {
    kubectl('describe', 'pod', 'documents');
    kubectl('logs', 'documents', '--all-containers', '--prefix');
    throw error;
  }
}

const modes = { compose, chart };
const mode = modes[process.argv[2]];
if (!mode) throw new Error('Say what to start: compose or chart');
mode();
