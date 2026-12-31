import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { BlockList } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const chart = fileURLToPath(new URL('..', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'mcp-programs-chart-'));
const WEB = 'fixture-librechat';
const HOST = `${WEB}-agent-host`;
const NAME = `${WEB}-mcp-programs`;
const TOKEN = '/run/mcp-programs-token/token';

function render(...values) {
  const files = values.flatMap((value, index) => {
    const file = join(fixture, `values-${index}.yaml`);
    writeFileSync(file, yaml.dump(value));
    return ['-f', file];
  });
  return execFileSync('helm', ['template', 'fixture', fixture, ...files], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
const objects = (...values) => yaml.loadAll(render(...values)).filter(Boolean);
const find = (docs, kind, name) =>
  docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
const podOf = (docs, name) => find(docs, 'Deployment', name).spec.template.spec;
const named = (list, name) => (list ?? []).find((entry) => entry.name === name);
const namesOf = (list) => (list ?? []).map(({ name }) => name).sort();
const matches = (selector, labels) =>
  Object.entries(selector).every(([key, value]) => labels[key] === value);

/** Says which addresses these peers of a network policy take in. */
function readPeers(peers) {
  const family = (address) => (address.includes(':') ? 'ipv6' : 'ipv4');
  const add = (list, range) => {
    const [address, prefix] = range.split('/');
    list.addSubnet(address, Number(prefix), family(address));
    return list;
  };
  const rules = peers.map(({ ipBlock }) => ({
    family: family(ipBlock.cidr),
    range: add(new BlockList(), ipBlock.cidr),
    except: ipBlock.except.reduce(add, new BlockList()),
  }));
  return (address) =>
    rules.some(
      (rule) =>
        rule.family === family(address) &&
        rule.range.check(address, rule.family) &&
        !rule.except.check(address, rule.family),
    );
}

const base = {
  mongodb: { enabled: false },
  meilisearch: { enabled: false },
  redis: { enabled: false },
  'librechat-rag-api': { enabled: false },
};
const on = { mcpPrograms: { enabled: true, tokenSecret: { name: 'programs-token' } } };
const split = {
  agentHost: {
    enabled: true,
    existingSecretName: 'run-env',
    tokenSecret: { name: 'run-token' },
    sharedImageVolume: false,
  },
  librechat: { existingConfigYaml: 'config' },
};

/** LibreChat and the agent host find the service and send the token. */
function checkClient(docs, name) {
  const pod = podOf(docs, name);
  const [client] = pod.containers;
  const settings = find(docs, 'ConfigMap', `${name}-configenv`).data;
  assert.equal(settings.MCP_PROGRAMS_URL, `http://${NAME}:3082`);
  assert.equal(settings.MCP_PROGRAMS_TOKEN_FILE, TOKEN);
  const mount = named(client.volumeMounts, 'mcp-programs-token');
  const { secret } = named(pod.volumes, 'mcp-programs-token');
  assert.equal(secret.secretName, 'programs-token');
  assert.equal(`${mount.mountPath}/${secret.items[0].path}`, TOKEN);
  assert.ok(mount.readOnly);
}

/** What holds however the users are set. */
function checkService(docs) {
  const deployment = find(docs, 'Deployment', NAME);
  const pod = deployment.spec.template.spec;
  const [service] = pod.containers;
  const [init] = pod.initContainers;
  assert.equal(pod.containers.length, 1);
  assert.equal(deployment.spec.replicas, 1);
  assert.equal(deployment.spec.strategy.type, 'Recreate');
  assert.equal(service.image, podOf(docs, WEB).containers[0].image);
  assert.equal(init.image, service.image);

  /** Nothing of LibreChat's: no variables, no account, and the token only where it is hashed. */
  assert.equal(pod.serviceAccountName, NAME);
  assert.equal(find(docs, 'ServiceAccount', NAME).metadata.annotations, undefined);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  for (const { envFrom, env } of [service, init]) {
    assert.equal(envFrom, undefined);
    assert.ok((env ?? []).every(({ name }) => name.startsWith('MCP_PROGRAMS_')));
  }
  assert.ok(namesOf(init.volumeMounts).includes('mcp-programs-token'));
  assert.ok(!namesOf(service.volumeMounts).includes('mcp-programs-token'));
  assert.ok(named(service.volumeMounts, 'verifier').readOnly);
  for (const { securityContext } of [service, init]) {
    assert.equal(securityContext.allowPrivilegeEscalation, false);
    assert.equal(securityContext.readOnlyRootFilesystem, true);
    assert.equal(securityContext.seccompProfile.type, 'RuntimeDefault');
    assert.deepEqual(securityContext.capabilities.drop, ['ALL']);
  }
  assert.equal(init.securityContext.capabilities.add, undefined);

  /** The selectors take in the pods of this Deployment and no others. */
  const { labels } = deployment.spec.template.metadata;
  const others = docs
    .filter(({ kind, metadata }) => kind === 'Deployment' && metadata.name !== NAME)
    .map(({ spec }) => spec.template.metadata.labels);
  const { spec: address } = find(docs, 'Service', NAME);
  assert.ok(matches(address.selector, labels));
  assert.ok(!others.some((other) => matches(address.selector, other)));
  assert.ok(!matches(find(docs, 'Service', WEB).spec.selector, labels));
  assert.equal(address.ports[0].port, 3082);
  return { pod, service, init, labels };
}

try {
  cpSync(chart, fixture, { recursive: true });
  const manifest = yaml.load(readFileSync(join(chart, 'Chart.yaml'), 'utf8'));
  delete manifest.dependencies;
  writeFileSync(join(fixture, 'Chart.yaml'), yaml.dump(manifest));

  /** Off by default, and then no other value of it changes anything. */
  assert.doesNotMatch(render(base), /mcp-programs|MCP_PROGRAMS/);
  const off = { mcpPrograms: { ...on.mcpPrograms, enabled: false, separateUsers: false } };
  assert.equal(render(base, off), render(base));
  assert.equal(render(base, split, off), render(base, split));

  /** The chart creates no Secret, and says what is missing. */
  const secrets = (docs) => docs.filter(({ kind }) => kind === 'Secret').length;
  assert.equal(secrets(objects(base, on)), secrets(objects(base)));
  assert.throws(
    () => render(base, { mcpPrograms: { enabled: true } }),
    /mcpPrograms\.tokenSecret\.name is required/,
  );

  const docs = objects(base, on);
  checkClient(docs, WEB);
  const { pod, service, init } = checkService(docs);
  assert.equal(service.securityContext.runAsUser, 0);
  assert.equal(service.securityContext.runAsNonRoot, false);
  const added = service.securityContext.capabilities.add;
  assert.deepEqual(added, ['CHOWN', 'DAC_OVERRIDE', 'KILL', 'SETGID', 'SETUID']);
  /** Kubernetes would open the folders on a claimed volume to that group. */
  assert.equal(pod.securityContext, undefined);
  assert.equal(init.command[0], 'sh');
  assert.equal(named(pod.volumes, 'folders').emptyDir.sizeLimit, '5Gi');

  const policy = find(docs, 'NetworkPolicy', NAME).spec;
  assert.deepEqual(policy.policyTypes, ['Ingress', 'Egress']);
  assert.equal(policy.ingress.length, 1);
  assert.equal(policy.ingress[0].from.length, 1);
  const web = find(docs, 'Deployment', WEB).spec.template.metadata.labels;
  assert.ok(matches(policy.ingress[0].from[0].podSelector.matchLabels, web));
  assert.equal(policy.egress.length, 2);
  const isOpen = readPeers(policy.egress[1].to);
  const privates = ['10.0.0.1', '100.64.0.1', '127.0.0.1', '168.63.129.16', '169.254.169.254'];
  privates.push('10.255.255.255', '100.127.255.255', '172.16.0.1', '172.31.255.255', '192.168.0.1');
  const publics = ['8.8.8.8', '9.255.255.255', '100.63.255.255', '100.128.0.1', '168.63.129.17'];
  publics.push('172.15.255.255', '172.32.0.1', '192.167.255.255', '192.169.0.1');
  for (const address of privates) {
    assert.ok(!isOpen(address), address);
    assert.ok(!isOpen(`64:ff9b::${address}`), `translated ${address}`);
  }
  for (const address of publics) {
    assert.ok(isOpen(address), address);
    assert.ok(isOpen(`64:ff9b::${address}`), `translated ${address}`);
  }
  for (const address of ['::1', 'fd00::1', 'fe80::1', '64:ff9b:1::1']) {
    assert.ok(!isOpen(address), address);
  }
  assert.ok(isOpen('2606:4700::1111'));

  /** What an operator adds. */
  const database = {
    to: [{ ipBlock: { cidr: '10.0.12.0/24' } }],
    ports: [{ port: 5432, protocol: 'TCP' }],
  };
  const own = objects(base, on, {
    librechat: { configEnv: { MCP_PROGRAMS_URL: 'http://elsewhere:1' } },
    mcpPrograms: {
      group: 2000,
      keepHours: 720,
      listenAddress: '::',
      storage: { existingClaim: 'folders' },
      volumes: [{ name: 'documents', configMap: { name: 'documents' } }],
      volumeMounts: [{ name: 'documents', mountPath: '/documents' }],
      networkPolicy: { egress: [database] },
      resources: { limits: { memory: '4Gi' } },
      nodeSelector: { pool: 'programs' },
    },
  });
  assert.equal(
    find(own, 'ConfigMap', `${WEB}-configenv`).data.MCP_PROGRAMS_URL,
    'http://elsewhere:1',
  );
  assert.deepEqual(find(own, 'NetworkPolicy', NAME).spec.egress.at(-1), database);
  assert.equal(find(own, 'NetworkPolicy', NAME).spec.egress.length, 3);
  const changed = podOf(own, NAME);
  const [container] = changed.containers;
  assert.equal(changed.nodeSelector.pool, 'programs');
  assert.equal(container.resources.limits.memory, '4Gi');
  assert.equal(container.resources.requests.memory, '128Mi');
  assert.equal(named(container.volumeMounts, 'documents').mountPath, '/documents');
  assert.equal(named(changed.volumes, 'folders').persistentVolumeClaim.claimName, 'folders');
  assert.deepEqual(Object.fromEntries(container.env.map(({ name, value }) => [name, value])), {
    MCP_PROGRAMS_LISTEN: '[::]:3082',
    MCP_PROGRAMS_KEEP_HOURS: '720',
    MCP_PROGRAMS_GROUP: '2000',
  });

  /** One user for all is what somebody chose, and it fits the Pod Security Standard "restricted". */
  const shared = objects(base, on, { mcpPrograms: { separateUsers: false } });
  const strict = checkService(shared);
  assert.equal(strict.pod.securityContext.fsGroup, 1000);
  for (const { securityContext } of [strict.service, strict.init]) {
    assert.equal(securityContext.runAsUser, 1000);
    assert.equal(securityContext.runAsNonRoot, true);
    assert.equal(securityContext.capabilities.add, undefined);
  }
  for (const separateUsers of ['false', null]) {
    assert.throws(() => render(base, on, { mcpPrograms: { separateUsers } }), /true or false/);
  }

  /** With the agent host both ask the service, and its own policy lets it. */
  const both = objects(base, split, on);
  checkClient(both, WEB);
  checkClient(both, HOST);
  const { labels } = checkService(both);
  const from = find(both, 'NetworkPolicy', NAME).spec.ingress[0].from;
  const host = find(both, 'Deployment', HOST).spec.template.metadata.labels;
  assert.ok(from.some(({ podSelector }) => matches(podSelector.matchLabels, host)));
  assert.ok(
    find(both, 'NetworkPolicy', HOST).spec.egress.some(
      ({ to, ports }) =>
        ports?.[0].port === 3082 &&
        to.some(({ podSelector }) => podSelector && matches(podSelector.matchLabels, labels)),
    ),
  );

  const long = objects(base, on, { fullnameOverride: 'a'.repeat(63) });
  const ours = long.filter(({ metadata }) => metadata.name.includes('mcp-programs'));
  assert.equal(ours.length, 4);
  for (const { metadata } of ours) assert.ok(metadata.name.length <= 63);
  console.log('mcp programs chart: ok');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
