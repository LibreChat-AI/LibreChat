import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const chart = fileURLToPath(new URL('..', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'extraction-chart-'));
const TOKEN = '/run/extraction/client/token';

function render(...values) {
  const files = values.flatMap((value, index) => {
    const file = join(fixture, `values-${index}.yaml`);
    writeFileSync(file, yaml.dump(value));
    return ['-f', file];
  });
  const text = execFileSync('helm', ['template', 'fixture', fixture, ...files], {
    encoding: 'utf8',
  });
  return yaml.loadAll(text).filter(Boolean);
}
const find = (docs, kind, name) =>
  docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
const podOf = (docs, name) => find(docs, 'Deployment', name).spec.template.spec;
const named = (list, name) => (list ?? []).find((entry) => entry.name === name);
const mountsOf = (container) =>
  Object.fromEntries((container.volumeMounts ?? []).map(({ name, ...mount }) => [name, mount]));
const envOf = ({ env }) => Object.fromEntries((env ?? []).map(({ name, value }) => [name, value]));

/** The service beside `client`, which is LibreChat or the agent host. */
function checkPod(pod, clientName) {
  const client = named(pod.containers, clientName);
  const service = named(pod.containers, 'extraction');
  const init = named(pod.initContainers, 'extraction-init');
  assert.deepEqual(init.args, ['node', 'dist/provision.js']);
  assert.equal(service.image, init.image);

  for (const container of [service, init]) {
    assert.equal(container.envFrom, undefined, 'the service gets no variables of LibreChat');
    assert.ok(Object.keys(envOf(container)).every((name) => name.startsWith('EXTRACTION_')));
    assert.equal(container.command, undefined, 'the entry point of the image stays');
    assert.deepEqual(container.securityContext, {
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
      privileged: false,
      readOnlyRootFilesystem: true,
      runAsGroup: 10001,
      runAsNonRoot: true,
      runAsUser: 10001,
      seccompProfile: { type: 'RuntimeDefault' },
    });
    const { 'extraction-empty': hidden } = mountsOf(container);
    assert.equal(hidden.mountPath, '/var/run/secrets/kubernetes.io/serviceaccount');
  }

  assert.deepEqual(Object.keys(mountsOf(service)).sort(), [
    'extraction-empty',
    'extraction-jobs',
    'extraction-verifier',
  ]);
  assert.ok(mountsOf(service)['extraction-verifier'].readOnly);
  assert.ok(mountsOf(client)['extraction-token'].readOnly);
  assert.equal(mountsOf(client)['extraction-verifier'], undefined);
  assert.equal(mountsOf(client)['extraction-jobs'], undefined);

  assert.equal(envOf(service).EXTRACTION_HOST, '127.0.0.1');
  assert.equal(envOf(init).EXTRACTION_TOKEN_FILE, TOKEN);
  assert.equal(envOf(init).EXTRACTION_VERIFIER_FILE, envOf(service).EXTRACTION_VERIFIER_FILE);
  assert.equal(service.readinessProbe, undefined, 'LibreChat stays available without the service');
  for (const { name } of Object.values(pod.volumes)) {
    assert.equal(pod.volumes.filter((volume) => volume.name === name).length, 1);
  }
}

try {
  cpSync(chart, fixture, { recursive: true });
  const manifest = yaml.load(readFileSync(join(chart, 'Chart.yaml'), 'utf8'));
  delete manifest.dependencies;
  writeFileSync(join(fixture, 'Chart.yaml'), yaml.dump(manifest));
  const base = {
    mongodb: { enabled: false },
    meilisearch: { enabled: false },
    redis: { enabled: false },
    'librechat-rag-api': { enabled: false },
  };
  const web = 'fixture-librechat';

  const standard = render(base);
  checkPod(podOf(standard, web), web);
  const jobs = named(podOf(standard, web).volumes, 'extraction-jobs');
  assert.equal(jobs.emptyDir.sizeLimit, '512Mi', 'room for the pictures of one moment');
  const settings = find(standard, 'ConfigMap', `${web}-configenv`).data;
  assert.equal(settings.EXTRACTION_URL, 'http://127.0.0.1:8000');
  assert.equal(settings.EXTRACTION_TOKEN_FILE, TOKEN);

  const own = render(base, {
    initContainers: { mine: { image: 'busybox' } },
    volumes: [{ name: 'mine', emptyDir: {} }],
    volumeMounts: [{ name: 'mine', mountPath: '/mine' }],
    extraction: {
      port: 8123,
      concurrency: 2,
      image: { registry: 'registry.example.com', repository: 'mirror/extraction', tag: 'v1' },
      env: [{ name: 'EXTRACTION_REQUIRE_LANDLOCK', value: 'true' }],
    },
    librechat: { configEnv: { EXTRACTION_TOKEN_FILE: '/mine/token' } },
  });
  const pod = podOf(own, web);
  checkPod(pod, web);
  assert.ok(named(pod.initContainers, 'mine'));
  assert.ok(named(pod.volumes, 'mine'));
  const service = named(pod.containers, 'extraction');
  assert.equal(service.image, 'registry.example.com/mirror/extraction:v1');
  assert.equal(envOf(service).EXTRACTION_PORT, '8123');
  assert.equal(envOf(service).EXTRACTION_CONCURRENCY, '2');
  assert.equal(envOf(service).EXTRACTION_REQUIRE_LANDLOCK, 'true');
  const ownSettings = find(own, 'ConfigMap', `${web}-configenv`).data;
  assert.equal(ownSettings.EXTRACTION_URL, 'http://127.0.0.1:8123');
  assert.equal(ownSettings.EXTRACTION_TOKEN_FILE, '/mine/token');

  const off = JSON.stringify(render(base, { extraction: { enabled: false } }));
  assert.ok(!off.includes('extraction') && !off.includes('EXTRACTION'));

  const host = `${web}-agent-host`;
  const split = render(base, {
    agentHost: {
      enabled: true,
      existingSecretName: 'run-env',
      tokenSecret: { name: 'token' },
      sharedImageVolume: false,
    },
    librechat: {
      configYamlContent: yaml.dump({
        endpoints: {
          agents: {
            host: {
              url: `http://${host}:3081`,
              webUrl: `http://${web}:3080`,
              tokenFile: '/etc/librechat/agent-host/token',
            },
          },
        },
      }),
    },
  });
  checkPod(podOf(split, web), web);
  checkPod(podOf(split, host), 'agent-host');
  assert.equal(
    find(split, 'ConfigMap', `${host}-configenv`).data.EXTRACTION_URL,
    'http://127.0.0.1:8000',
  );
  console.log('extraction chart: ok');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
