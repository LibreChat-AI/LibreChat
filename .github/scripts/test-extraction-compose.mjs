import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'extraction-compose-'));
process.on('exit', () => rmSync(fixture, { recursive: true, force: true }));

const read = (file) => readFileSync(join(root, file), 'utf8');
const names = [
  'docker-compose.yml',
  'docker-compose.agent-host.yml',
  'docker-compose.langfuse-fanout.yml',
  'deploy-compose.yml',
  'deploy-compose.langfuse-fanout.yml',
];
for (const name of names) copyFileSync(join(root, name), join(fixture, name));
copyFileSync(join(root, 'agent-host.env.example'), join(fixture, '.env.agent-host'));

/** The commented section `title` of the override example, as someone uncomments it. */
function example(title) {
  const lines = read('docker-compose.override.yml.example').split(/\r?\n/);
  const start = lines.indexOf(`# # ${title}`);
  assert.notEqual(start, -1, `the override example has a section "${title}"`);
  const section = lines.slice(start + 1);
  return `services:\n${section
    .slice(0, section.indexOf(''))
    .map((line) => line.replace(/^# ?/, ''))
    .join('\n')}\n`;
}

const required = {
  PORT: '3080',
  UID: '1000',
  GID: '1000',
  AGENT_HOST_TOKEN: 'fixture',
  AGENT_SIGNING_KEY: 'fixture',
  LANGFUSE_FANOUT_CENTRAL_AUTH_HEADER: 'fixture',
  MONGO_AGENT_HOST_PASSWORD: 'fixture',
  MONGO_APP_PASSWORD: 'fixture',
  MONGO_ROOT_PASSWORD: 'fixture',
  REDIS_PASSWORD: 'fixture',
};

function render(files, { env = '', override } = {}) {
  const lines = Object.entries(required).map((entry) => entry.join('='));
  writeFileSync(join(fixture, '.env'), `${env}\n${lines.join('\n')}\n`);
  if (override) writeFileSync(join(fixture, 'override.yml'), override);
  const merged = override ? [...files, 'override.yml'] : files;
  const { PATH, HOME, USERPROFILE, SYSTEMROOT, PROGRAMFILES, APPDATA } = process.env;
  const args = [...merged.flatMap((file) => ['-f', file]), 'config', '--format', 'json'];
  return JSON.parse(
    execFileSync('docker', ['compose', ...args], {
      cwd: fixture,
      encoding: 'utf8',
      env: { PATH, HOME, USERPROFILE, SYSTEMROOT, PROGRAMFILES, APPDATA },
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
}
const volumesOf = (service) =>
  Object.fromEntries(
    (service.volumes ?? [])
      .filter(({ type }) => type === 'volume')
      .map((mount) => [mount.source, { target: mount.target, readOnly: mount.read_only === true }]),
  );
const networksOf = (service) => Object.keys(service.networks ?? {});

const recipes = [
  ['docker-compose.yml'],
  ['docker-compose.yml', 'docker-compose.agent-host.yml'],
  ['docker-compose.yml', 'docker-compose.langfuse-fanout.yml'],
  ['deploy-compose.yml'],
  ['deploy-compose.yml', 'deploy-compose.langfuse-fanout.yml'],
];

for (const files of recipes) {
  // An .env from before the service exists has none of its variables.
  const { services, networks } = render(files);
  const { api, extraction, 'extraction-init': init } = services;
  const clients = [api, services['agent-host']].filter(Boolean);

  for (const client of clients) {
    assert.equal(client.environment.EXTRACTION_URL, 'http://extraction:8000');
    assert.ok(networksOf(client).includes('extraction'));
    assert.deepEqual(volumesOf(client)['extraction-token'], {
      target: '/run/extraction',
      readOnly: true,
    });
    assert.equal(volumesOf(client)['extraction-verifier'], undefined);
    assert.equal(client.depends_on?.extraction, undefined, 'LibreChat starts without the service');
  }
  assert.ok(networksOf(api).includes('default'));

  assert.equal(networks.extraction.internal, true);
  assert.deepEqual(networksOf(extraction), ['extraction']);
  assert.equal(init.network_mode, 'none');
  assert.deepEqual(Object.keys(volumesOf(extraction)), ['extraction-verifier']);
  assert.ok(volumesOf(extraction)['extraction-verifier'].readOnly);
  assert.equal(extraction.image, init.image);
  for (const service of [extraction, init]) {
    assert.ok(Object.keys(service.environment ?? {}).every((key) => key.startsWith('EXTRACTION_')));
    assert.equal(service.env_file, undefined);
    assert.equal(service.ports, undefined);
    assert.equal(service.read_only, true);
    assert.equal(service.user, '10001:10001');
    assert.deepEqual(service.cap_drop, ['ALL']);
    assert.deepEqual(service.security_opt, ['no-new-privileges:true']);
    assert.ok(Number(service.mem_limit) > 0 && service.pids_limit > 0);
  }
  assert.equal(extraction.init, undefined);
  assert.equal(
    extraction.depends_on['extraction-init'].condition,
    'service_completed_successfully',
  );

  // Documents are read inside LibreChat again, and nothing pulls the image.
  const off = render(files, {
    env: 'EXTRACTION_URL=',
    override: example('WITHOUT THE DOCUMENT SERVICE'),
  });
  assert.equal(off.services.extraction, undefined);
  assert.equal(off.services['extraction-init'], undefined);
  assert.equal(off.services.api.environment.EXTRACTION_URL, '');
}

const host = render(['docker-compose.yml'], {
  env: 'EXTRACTION_URL=',
  override: example('HOST NETWORK'),
});
assert.equal(host.services.api.network_mode, 'host');
assert.deepEqual(networksOf(host.services.api), []);

const pinned = render(['deploy-compose.yml'], {
  env: 'EXTRACTION_IMAGE=registry.example.com/extraction:v1',
});
assert.equal(pinned.services.extraction.image, 'registry.example.com/extraction:v1');
assert.equal(pinned.services['extraction-init'].image, 'registry.example.com/extraction:v1');

/* One version of the service everywhere, so that a release of LibreChat names it. */
const image = /code-interpreter-extraction:([^\s}`]+)/g;
const tag = /code-interpreter-extraction\n(?:# +#.*\n)*[ #]+tag: (\S+)/g;
const places = [
  ['docker-compose.yml', image, 2],
  ['deploy-compose.yml', image, 2],
  ['.env.example', image, 1],
  ['docs/document-extraction.md', image, 1],
  ['helm/librechat/templates/_helpers.tpl', tag, 1],
  ['helm/librechat/values.yaml', tag, 1],
  ['helm/librechat/readme.md', tag, 1],
];
const version = read('docker-compose.yml').match(/code-interpreter-extraction:([^\s}]+)/)[1];
assert.match(version, /^\d+\.\d+$/, 'a version, not a tag that moves');
for (const [file, pattern, count] of places) {
  const found = [...read(file).replaceAll('\r\n', '\n').matchAll(pattern)].map((match) => match[1]);
  /* YAML reads 1.340 without quotes as 1.34. */
  const expected = pattern === tag ? `"${version}"` : version;
  assert.deepEqual(found, Array(count).fill(expected), `the version in ${file}`);
}

console.log('Extraction Compose files: OK');
