import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const chart = fileURLToPath(new URL('..', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'agent-host-chart-'));
const TOKEN = '/etc/librechat/agent-host/token';
const LIBRECHAT = 'fixture-librechat';
const HOST = `${LIBRECHAT}-agent-host`;

const read = (file) => yaml.load(readFileSync(join(chart, file), 'utf8'));

/** Renders the chart without its subcharts; `values` go on top of a complete setup. */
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

/* What the run process does not start with. */
const [, names] = readFileSync(
  join(chart, '../../packages/api/src/agents/host/secrets.ts'),
  'utf8',
).match(/WEB_SECRETS = \[([^\]]*)\]/);
const webSecrets = names.match(/\w+/g);
assert.ok(webSecrets.includes('JWT_SECRET'));

const config = (host) => yaml.dump({ endpoints: { agents: { host } } });
const on = {
  librechat: {
    configEnv: {
      APP_TITLE: 'Chat',
      OPENID_ISSUER: 'web',
      PORT: '1',
      ...Object.fromEntries(webSecrets.map((name) => [name, 'web'])),
    },
    imageVolume: { enabled: false },
    configYamlContent: config({
      url: `http://${HOST}:3081`,
      webUrl: `http://${LIBRECHAT}:3080`,
      tokenFile: TOKEN,
    }),
  },
  global: { librechat: { env: [{ name: 'WEB_ONLY', value: '1' }] } },
  agentHost: {
    enabled: true,
    existingSecretName: 'run-env',
    tokenSecret: { name: 'run-token' },
    configEnv: { APP_TITLE: 'Runs', EXTRA: 1 },
  },
};

try {
  cpSync(join(chart, 'templates'), join(fixture, 'templates'), { recursive: true });
  const metadata = read('Chart.yaml');
  delete metadata.dependencies;
  writeFileSync(join(fixture, 'Chart.yaml'), yaml.dump(metadata));
  const defaults = read('values.yaml');
  for (const name of ['mongodb', 'meilisearch', 'redis', 'librechat-rag-api']) {
    defaults[name].enabled = false;
  }
  writeFileSync(join(fixture, 'values.yaml'), yaml.dump(defaults));

  /* Off, none of its other values may change the output. */
  assert.doesNotMatch(render(), /agent-host/);
  assert.equal(render({ agentHost: { ...on.agentHost, enabled: false } }), render());

  const docs = objects(on);
  const web = find(docs, 'Deployment', LIBRECHAT).spec.template.spec;
  const deployment = find(docs, 'Deployment', HOST);
  const pod = deployment.spec.template.spec;
  const [host] = pod.containers;

  assert.deepEqual(host.command, [
    '/usr/local/libexec/librechat/node',
    '/app/api/server/agent-host.js',
  ]);
  assert.equal(host.image, web.containers[0].image);
  assert.deepEqual(find(docs, 'ConfigMap', `${HOST}-configenv`).data, {
    APP_TITLE: 'Runs',
    EXTRA: '1',
    EXTRACTION_TOKEN_FILE: '/run/extraction/client/token',
    EXTRACTION_URL: 'http://127.0.0.1:8000',
  });
  assert.deepEqual(host.envFrom, [
    { configMapRef: { name: `${HOST}-configenv` } },
    { secretRef: { name: 'run-env' } },
  ]);
  assert.deepEqual(
    host.env.map(({ name, value }) => [name, value]),
    [
      ['AGENT_HOST_TOKEN', undefined],
      ['NODE_ENV', 'production'],
      ['HOST', '0.0.0.0'],
      ['PORT', '3081'],
    ],
  );
  assert.equal(pod.serviceAccountName, HOST);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(host.securityContext.allowPrivilegeEscalation, false);
  assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.equal(host.readinessProbe.httpGet.path, '/readyz');
  assert.equal(host.livenessProbe.httpGet.path, '/livez');
  assert.equal(host.startupProbe.httpGet.path, '/livez');
  /* 60 s of shutdown after the pause. */
  assert.ok(
    pod.terminationGracePeriodSeconds >= 60 + Number(host.lifecycle.preStop.exec.command[1]),
  );

  /* The web process finds the token where librechat.yaml says, the run process in its environment. */
  const mount = web.containers[0].volumeMounts.find(({ name }) => name === 'agent-host-token');
  const { secret } = web.volumes.find(({ name }) => name === 'agent-host-token');
  assert.equal(secret.secretName, 'run-token');
  assert.equal(`${mount.mountPath}/${secret.items[0].path}`, TOKEN);
  assert.deepEqual(host.env[0].valueFrom.secretKeyRef, {
    name: secret.secretName,
    key: secret.items[0].key,
  });
  assert.ok(!(pod.volumes ?? []).some(({ secret: file }) => file));

  /* No selector may take in the pods of the other Deployment. */
  const service = find(docs, 'Service', HOST);
  const policy = find(docs, 'NetworkPolicy', HOST).spec;
  const labels = deployment.spec.template.metadata.labels;
  const matches = (selector, target) =>
    Object.entries(selector).every(([key, value]) => target[key] === value);
  const webLabels = find(docs, 'Deployment', LIBRECHAT).spec.template.metadata.labels;
  for (const selector of [service.spec.selector, policy.podSelector.matchLabels]) {
    assert.ok(matches(selector, labels) && !matches(selector, webLabels));
  }
  assert.ok(!matches(find(docs, 'Service', LIBRECHAT).spec.selector, labels));

  assert.deepEqual(policy.policyTypes, ['Ingress', 'Egress']);
  assert.equal(policy.ingress.length, 1);
  /* In: the web process and other replicas of this one. */
  const [fromWeb, fromReplica, ...more] = policy.ingress[0].from;
  assert.equal(more.length, 0);
  assert.ok(matches(fromWeb.podSelector.matchLabels, webLabels));
  assert.ok(matches(fromReplica.podSelector.matchLabels, labels));
  assert.ok(!matches(fromReplica.podSelector.matchLabels, webLabels));
  assert.deepEqual(
    policy.egress.map(({ ports }) => ports.map(({ port }) => port)),
    [[53, 53], [3080], [3081], [443]],
  );
  assert.ok(policy.egress.every(({ to }) => to.length > 0));
  assert.deepEqual(policy.egress[2].to, [fromReplica]);
  /* The same list as in the policy of the MCP programs, whose test checks what is in it. */
  const programs = objects(on, { mcpPrograms: { enabled: true, tokenSecret: { name: 'token' } } });
  assert.deepEqual(
    policy.egress[3].to,
    find(programs, 'NetworkPolicy', `${LIBRECHAT}-mcp-programs`).spec.egress[1].to,
  );

  const other = objects(on, {
    service: { containerPort: 3090 },
    agentHost: {
      networkPolicy: {
        publicPorts: [],
        metricsFrom: [{ podSelector: { matchLabels: { app: 'metrics' } } }],
        egress: [{ to: [{ ipBlock: { cidr: '10.0.12.0/24' } }], ports: [{ port: 27017 }] }],
      },
    },
  });
  const changed = find(other, 'NetworkPolicy', HOST).spec;
  assert.equal(changed.ingress[0].from.length, 3);
  assert.deepEqual(
    changed.egress.map(({ ports }) => ports[0].port),
    [53, 3090, 3081, 27017],
  );
  assert.equal(
    find(objects(on, { agentHost: { networkPolicy: { enabled: false } } }), 'NetworkPolicy', HOST),
    undefined,
  );

  /* Names stay valid, apart and matched to each other at the limit of 63 characters. */
  const long = 'a'.repeat(63);
  const names = objects(on, {
    fullnameOverride: long,
    librechat: { configYamlContent: '', existingConfigYaml: 'mine' },
  })
    .filter(({ kind }) => kind === 'Deployment')
    .map(({ metadata: { name } }) => name);
  assert.equal(new Set(names).size, 2);
  assert.ok(names.every((name) => name.length <= 63));

  const refused = (value, message) => assert.throws(() => render(on, value), message);
  refused({ agentHost: { existingSecretName: '' } }, /agentHost\.existingSecretName is required/);
  refused(
    { global: { librechat: { existingSecretName: 'run-env' } } },
    /must not be global\.librechat\.existingSecretName/,
  );
  refused({ agentHost: { tokenSecret: { name: '' } } }, /agentHost\.tokenSecret\.name is required/);
  refused({ librechat: { configYamlContent: '' } }, new RegExp(`url: http://${HOST}:3081`));
  refused(
    { librechat: { configYamlContent: config({ url: 'http://a', webUrl: 'http://b' }) } },
    /agentHost\.enabled needs this/,
  );

  const uploads = {
    volumes: [{ name: 'uploads', persistentVolumeClaim: { claimName: 'uploads' } }],
    volumeMounts: [{ name: 'uploads', mountPath: '/app/uploads' }],
  };
  const volume = (shared, accessModes) => ({
    librechat: { imageVolume: { enabled: true, accessModes } },
    agentHost: { sharedImageVolume: shared, ...uploads },
    ...uploads,
  });
  const mounted = (value) =>
    find(objects(on, value), 'Deployment', HOST).spec.template.spec.volumes.some(
      ({ name }) => name === 'image-volume',
    );
  refused(volume(null, 'ReadWriteMany'), /Set agentHost\.sharedImageVolume/);
  refused(volume(true, 'ReadWriteOnce'), /ReadWriteMany/);
  const local = volume(true, 'ReadWriteMany');
  assert.equal(mounted(local), true);
  refused({ ...local, volumeMounts: [] }, /\/app\/uploads.*, volumeMounts has none/);
  refused(
    { ...local, agentHost: { ...local.agentHost, volumeMounts: [] } },
    /\/app\/uploads.*agentHost\.volumeMounts has none/,
  );
  assert.equal(mounted(volume(false, 'ReadWriteOnce')), false);

  console.log('Agent host chart: OK');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
