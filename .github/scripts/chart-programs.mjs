/**
 * Starts the program service in a cluster the way the chart does and has it run programs for
 * LibreChat's own code, in a pod with the settings, labels and user of LibreChat's.
 *
 * Usage: node .github/scripts/chart-programs.mjs <image>
 * Needs helm, docker, and a `kind` cluster with IPv4 and IPv6 for kubectl that has the image.
 */
import assert from 'node:assert/strict';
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
const HOST = `${WEB}-agent-host`;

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

/** Stands for the agent host: a pod with its labels, which its policy selects. */
function agentHost(docs) {
  const { spec } = docs.find(
    ({ kind, metadata }) => kind === 'Deployment' && metadata.name === HOST,
  );
  const pod = neighbour('agent-host', 1);
  return { ...pod, metadata: { ...pod.metadata, labels: spec.template.metadata.labels } };
}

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

/** Addresses outside the cluster, on the port that the agent host may use. */
const outside = {
  closed: [
    '168.63.129.16:443',
    '[64:ff9b::a00:1]:443',
    '[64:ff9b::a83f:8110]:443',
    '[64:ff9b::a9fe:a9fe]:443',
    '[64:ff9b:1::1]:443',
  ],
  public: ['[64:ff9b::808:808]:443'],
  /** Not public, and opened with `networkPolicy.egress`. */
  allowed: ['[64:ff9b::c0a8:1]:443'],
};
const allow = [{ to: [{ ipBlock: { cidr: '64:ff9b::c0a8:1/128' } }], ports: [{ port: 443 }] }];

/** A container next to the cluster's node that has these addresses, as a translator would. */
function startOutside() {
  const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  const hosts = Object.values(outside)
    .flat()
    .map((address) => address.replace(/^\[?(.+?)\]?:\d+$/, '$1'));
  const add = hosts.map((host) => `ip addr add ${host}/${host.includes(':') ? 128 : 32} dev lo`);
  const serve = `exec node -e "require('net').createServer((s) => s.end()).listen(443, '::')"`;
  const privileges = ['--user', '0', '--cap-add', 'NET_ADMIN'];
  const command = ['--entrypoint', 'sh', image, '-c', [...add, serve].join(' && ')];
  docker('run', '--detach', '--name', 'outside', '--network', 'kind', ...privileges, ...command);
  const [network] = JSON.parse(docker('inspect', 'outside'));
  const { IPAddress, GlobalIPv6Address } = network.NetworkSettings.Networks.kind;
  const node = read('get', 'nodes', '-o', 'jsonpath={.items[0].metadata.name}');
  /** Only this port: on the machine of the check the address can also be its name server. */
  const port = ['to', '168.63.129.16', 'ipproto', 'tcp', 'dport', '443'];
  docker('exec', node, 'ip', 'rule', 'add', ...port, 'table', '443');
  docker('exec', node, 'ip', 'route', 'add', 'default', 'via', IPAddress, 'table', '443');
  docker('exec', node, 'ip', '-6', 'route', 'add', '64:ff9b::/32', 'via', GlobalIPv6Address);
}

/** Closed on every side, to see whether the network of this cluster enforces policies at all. */
const closed = {
  apiVersion: 'networking.k8s.io/v1',
  kind: 'NetworkPolicy',
  metadata: { name: 'closed' },
  spec: { podSelector: { matchLabels: { role: 'closed' } }, policyTypes: ['Egress'] },
};

/** Runs in a pod. */
async function connectAll(addresses) {
  const { connect } = require('node:net');
  const answers = addresses.map(
    (address) =>
      new Promise((resolve) => {
        const [, host, port] = /^\[?(.+?)\]?:(\d+)$/.exec(address);
        const socket = connect({ host, port, timeout: 3000 });
        const done = (isOpen) => {
          socket.destroy();
          resolve(isOpen);
        };
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
      }),
  );
  console.log(JSON.stringify(await Promise.all(answers)));
}

/** Which of the addresses a pod reaches. */
function reachedFrom(namespace, pod, addresses) {
  const script = `(${connectAll})(${JSON.stringify(addresses)})`;
  const answers = JSON.parse(read('-n', namespace, 'exec', pod, '--', 'node', '-e', script));
  return addresses.filter((_address, index) => answers[index]);
}

/** Installs what the chart renders for the service into a namespace with this security standard. */
function install(namespace, standard, values, extra = () => []) {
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

  const ours = docs.filter(
    ({ kind, metadata }) =>
      metadata.name === NAME || (kind === 'NetworkPolicy' && metadata.name === HOST),
  );
  const file = join(fixture, `${namespace}.yaml`);
  const pods = [client(docs), ...extra(docs)];
  writeFileSync(file, [...ours, ...pods].map((doc) => yaml.dump(doc)).join('---\n'));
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
    ...allow,
  ];
  const values = {
    librechat: { existingConfigYaml: 'config' },
    agentHost: {
      enabled: true,
      existingSecretName: 'run-env',
      tokenSecret: { name: 'run-token' },
      sharedImageVolume: false,
      networkPolicy: { egress: allow },
    },
    mcpPrograms: { group: 2000, networkPolicy: { egress } },
  };
  startOutside();
  install('own-users', 'baseline', values, (docs) => [
    neighbour('mongodb', 27017),
    neighbour('opened', 5432),
    neighbour('closed', 1),
    agentHost(docs),
    closed,
  ]);
  const addressOf = (pod) =>
    read('-n', 'own-users', 'get', 'pod', pod, '-o', 'jsonpath={.status.podIP}');
  const mongodb = `${addressOf('mongodb')}:27017`;
  const service = ['-n', 'default', 'get', 'service', 'kubernetes'];
  const cluster = `${read(...service, '-o', 'jsonpath={.spec.clusterIP}')}:443`;
  const exec = ['-n', 'own-users', 'exec'];
  /** Otherwise an address that nobody reaches would look like a policy at work. */
  const all = [mongodb, cluster, ...Object.values(outside).flat()];
  assert.deepEqual(reachedFrom('own-users', 'client', all), all);
  const isEnforced = reachedFrom('own-users', 'closed', [mongodb]).length === 0;
  if (!isEnforced) {
    console.log('::warning::This cluster does not enforce network policies. They were not tested.');
  }
  const open = [...outside.public, ...outside.allowed];
  const settings = ['GROUP=2000', `OPEN=${[`${addressOf('opened')}:5432`, ...open]}`];
  if (!isEnforced) settings.push('NO_POLICY=1');
  if (isEnforced) assert.deepEqual(reachedFrom('own-users', 'agent-host', all), open);
  const forbidden = [mongodb, cluster, ...outside.closed];
  run(...exec, 'client', '--', 'env', ...settings, 'node', '/test/ask.cjs', '1', ...forbidden);
});

console.log('== one user for all, namespace "restricted"');
check('one-user', () => {
  install('one-user', 'restricted', { mcpPrograms: { separateUsers: false } });
  run('-n', 'one-user', 'exec', 'client', '--', 'node', '/test/ask.cjs', 'shared');
});
