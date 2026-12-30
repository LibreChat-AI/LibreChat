/**
 * Starts the program service in a cluster the way the chart does and has it run programs for
 * LibreChat's own code, in a pod with the settings, labels and user of LibreChat's.
 *
 * Usage: node .github/scripts/chart-programs.mjs <image>
 * Needs helm, and a cluster for kubectl that has the image.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const [, registry, repository, tag] = /^([^/]+)\/(.+):([^:]+)$/.exec(process.argv[2] ?? '') ?? [];
if (!tag) throw new Error('Name the image as <registry>/<repository>:<tag>');
const image = process.argv[2];
const root = fileURLToPath(new URL('../..', import.meta.url));
const scripts = join(root, '.github/scripts');
const fixture = mkdtempSync(join(tmpdir(), 'programs-chart-'));
const WEB = 'fixture-librechat';
const NAME = `${WEB}-mcp-programs`;

const run = (...args) => execFileSync('kubectl', args, { stdio: ['ignore', 'inherit', 'inherit'] });
const read = (...args) => execFileSync('kubectl', args, { encoding: 'utf8' }).trim();

function render(values) {
  const file = join(fixture, 'values.yaml');
  writeFileSync(file, yaml.dump(values));
  const text = execFileSync('helm', ['template', 'fixture', join(fixture, 'chart'), '-f', file], {
    encoding: 'utf8',
  });
  return yaml.loadAll(text).filter(Boolean);
}

/** Fits the Pod Security Standard "restricted", so that it starts in both namespaces. */
const strict = {
  allowPrivilegeEscalation: false,
  capabilities: { drop: ['ALL'] },
  runAsNonRoot: true,
  runAsUser: 1000,
  seccompProfile: { type: 'RuntimeDefault' },
};

/** A pod that answers on a port, for programs to try. */
const neighbour = (name, port) => ({
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name, labels: { role: name } },
  spec: {
    containers: [
      {
        name,
        image,
        command: ['node', '-e', `require('net').createServer((s) => s.end()).listen(${port})`],
        securityContext: strict,
        readinessProbe: { tcpSocket: { port } },
      },
    ],
  },
});

/** LibreChat's pod with everything that belongs to the service, and nothing else. */
function client(docs) {
  const find = (kind, name) => docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
  const { metadata, spec } = find('Deployment', WEB).spec.template;
  const [web] = spec.containers;
  const isOurs = ({ name }) => name === 'mcp-programs-token';
  const env = Object.entries(find('ConfigMap', `${WEB}-configenv`).data)
    .filter(([key]) => key.startsWith('MCP_PROGRAMS_'))
    .map(([name, value]) => ({ name, value }));
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'client', labels: metadata.labels },
    spec: {
      containers: [
        {
          name: 'client',
          image,
          command: ['sleep', 'infinity'],
          securityContext: { ...web.securityContext, ...strict },
          env,
          volumeMounts: [
            ...web.volumeMounts.filter(isOurs),
            { name: 'scripts', mountPath: '/test' },
          ],
        },
      ],
      volumes: [
        ...spec.volumes.filter(isOurs),
        { name: 'scripts', configMap: { name: 'scripts' } },
      ],
    },
  };
}

/** Closed on every side, to see whether the network of this cluster enforces policies at all. */
const closed = {
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: 'closed' },
  spec: { podSelector: { matchLabels: { role: 'closed' } }, policyTypes: ['Egress'] },
};

const connect = (address) =>
  `const [host,port]="${address}".split(":");const s=require("net").connect({host,port,timeout:3000});` +
  's.on("connect",()=>{console.log("connected");process.exit()});' +
  's.on("timeout",()=>process.exit());s.on("error",()=>process.exit())';

/** Installs what the chart renders for the service into a namespace with this security standard. */
function install(namespace, standard, values, extra = []) {
  const docs = render({
    image: { registry, repository, tag, pullPolicy: 'Never' },
    mongodb: { enabled: false },
    meilisearch: { enabled: false },
    redis: { enabled: false },
    'librechat-rag-api': { enabled: false },
    ...values,
    mcpPrograms: {
      enabled: true,
      tokenSecret: { name: 'programs-token' },
      volumes: [{ name: 'scripts', configMap: { name: 'scripts' } }],
      volumeMounts: [{ name: 'scripts', mountPath: '/test' }],
      ...values.mcpPrograms,
    },
  });
  const kubectl = (...args) => run('-n', namespace, ...args);
  run('create', 'namespace', namespace);
  run('label', 'namespace', namespace, `pod-security.kubernetes.io/enforce=${standard}`);
  const files = {
    'ask.cjs': join(scripts, 'ask-programs.cjs'),
    'probe.mjs': join(scripts, 'program-probe.mjs'),
  };
  const from = Object.entries(files).map(([name, file]) => `--from-file=${name}=${file}`);
  kubectl('create', 'configmap', 'scripts', ...from);
  const token = `--from-literal=token=${'t'.repeat(40)}`;
  kubectl('create', 'secret', 'generic', 'programs-token', token);

  const ours = docs.filter(({ metadata }) => metadata.name === NAME);
  const file = join(fixture, `${namespace}.yaml`);
  writeFileSync(file, [...ours, client(docs), ...extra].map((doc) => yaml.dump(doc)).join('---\n'));
  kubectl('apply', '-f', file);
  kubectl('rollout', 'status', `deployment/${NAME}`, '--timeout=180s');
  kubectl('wait', '--for=condition=Ready', '--timeout=120s', 'pod', '--all');
  kubectl('logs', `deployment/${NAME}`);
}

function check(namespace, task) {
  try {
    task();
  } catch (error) {
    run('-n', namespace, 'get', 'pods,networkpolicies', '-o', 'wide');
    run('-n', namespace, 'describe', 'pods');
    run('-n', namespace, 'logs', `deployment/${NAME}`, '--all-containers', '--prefix');
    throw error;
  }
}

cpSync(join(root, 'helm/librechat'), join(fixture, 'chart'), { recursive: true });
const manifest = yaml.load(readFileSync(join(root, 'helm/librechat/Chart.yaml'), 'utf8'));
delete manifest.dependencies;
writeFileSync(join(fixture, 'chart', 'Chart.yaml'), yaml.dump(manifest));

console.log('== users of their own, namespace "baseline"');
check('own-users', () => {
  const egress = [
    { to: [{ podSelector: { matchLabels: { role: 'opened' } } }], ports: [{ port: 5432 }] },
  ];
  install('own-users', 'baseline', { mcpPrograms: { group: 2000, networkPolicy: { egress } } }, [
    neighbour('mongodb', 27017),
    neighbour('opened', 5432),
    neighbour('closed', 1),
    closed,
  ]);
  const addressOf = (pod) =>
    read('-n', 'own-users', 'get', 'pod', pod, '-o', 'jsonpath={.status.podIP}');
  const mongodb = `${addressOf('mongodb')}:27017`;
  const exec = ['-n', 'own-users', 'exec'];
  assertOpen(read(...exec, 'client', '--', 'node', '-e', connect(mongodb)));
  const isEnforced = !read(...exec, 'closed', '--', 'node', '-e', connect(mongodb));
  if (!isEnforced) {
    console.log('::warning::This cluster does not enforce network policies. They were not tested.');
  }
  const settings = ['GROUP=2000', `OPEN=${addressOf('opened')}:5432`];
  if (!isEnforced) settings.push('NO_POLICY=1');
  const forbidden = [mongodb, 'kubernetes.default.svc:443'];
  run(...exec, 'client', '--', 'env', ...settings, 'node', '/test/ask.cjs', '1', ...forbidden);
});

console.log('== one user for all, namespace "restricted"');
check('one-user', () => {
  install('one-user', 'restricted', { mcpPrograms: { separateUsers: false } });
  run('-n', 'one-user', 'exec', 'client', '--', 'node', '/test/ask.cjs', 'shared');
});

/** Otherwise a neighbour that nobody reaches would look like a policy at work. */
function assertOpen(answer) {
  if (answer !== 'connected') throw new Error('LibreChat does not reach its neighbour either');
}
