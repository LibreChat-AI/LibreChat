import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fixture = mkdtempSync(join(tmpdir(), 'agent-host-compose-'));
process.on('exit', () => rmSync(fixture, { recursive: true, force: true }));
for (const file of ['docker-compose.yml', 'docker-compose.agent-host.yml']) {
  copyFileSync(join(root, file), join(fixture, file));
}
copyFileSync(join(root, 'agent-host.env.example'), join(fixture, '.env.agent-host'));
/* What the run process does not start with. */
const [, names] = readFileSync(join(root, 'packages/api/src/agents/host/secrets.ts'), 'utf8').match(
  /WEB_SECRETS = \[([^\]]*)\]/,
);
const webSecrets = names.match(/\w+/g);
const own = {
  WEB_ONLY: 'web',
  REDIS_PASSWORD: 'fixture-redis-password',
  ...Object.fromEntries(webSecrets.map((name) => [name, 'web'])),
};
const shared = { AGENT_SIGNING_KEY: 'fixture-signing-key' };
const logins = {
  MONGO_ROOT_PASSWORD: 'fixture-root-password',
  MONGO_APP_PASSWORD: 'fixture-app-password',
  MONGO_AGENT_HOST_PASSWORD: 'fixture-host-password',
};
const settings = {
  UID: '1000',
  GID: '1000',
  LIBRECHAT_IMAGE_TAG: 'v1.2.3',
  AGENT_HOST_TOKEN: 'fixture-token',
  DOMAIN_CLIENT: 'https://chat.example.com',
  DOMAIN_SERVER: 'https://api.example.com',
  ...own,
  ...shared,
  ...logins,
};

function configuration(changes = {}) {
  const lines = Object.entries({ ...settings, ...changes }).map((entry) => entry.join('='));
  writeFileSync(
    join(fixture, '.env'),
    `${readFileSync(join(root, '.env.example'), 'utf8')}\n${lines.join('\n')}\n`,
  );
  const files = ['-f', 'docker-compose.yml', '-f', 'docker-compose.agent-host.yml'];
  const { PATH, HOME, USERPROFILE, SYSTEMROOT, PROGRAMFILES, APPDATA } = process.env;
  return JSON.parse(
    execFileSync('docker', ['compose', ...files, 'config', '--format', 'json'], {
      cwd: fixture,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH, HOME, USERPROFILE, SYSTEMROOT, PROGRAMFILES, APPDATA },
    }),
  );
}

const { services, secrets } = configuration();
const { api, redis, mongodb, 'agent-host': host, 'mongodb-logins': setup } = services;

assert.equal(host.image, 'ghcr.io/librechat-ai/librechat:v1.2.3');
assert.equal(api.image, host.image);
const [, copy] = readFileSync(join(root, 'Dockerfile'), 'utf8').match(/-m 0111 .* (\/\S+)/);
assert.deepEqual(host.command, [copy, '/app/api/server/agent-host.js']);
assert.equal(host.healthcheck.test[1], copy);
assert.equal(host.ports, undefined);
assert.deepEqual(Object.keys(host.networks), ['agents', 'extraction']);
const reachable = Object.entries(services).filter(([, { networks }]) => networks?.agents === null);
assert.deepEqual(reachable.map(([name]) => name).sort(), [
  'agent-host',
  'api',
  'meilisearch',
  'mongodb',
  'rag_api',
  'redis',
]);

/* Each process has its own login, and the run process nothing else of .env. */
const uri = (user, password) =>
  `mongodb://${user}:${password}@mongodb:27017/LibreChat?authSource=admin`;
assert.equal(api.environment.MONGO_URI, uri('librechat', logins.MONGO_APP_PASSWORD));
assert.equal(host.environment.MONGO_URI, uri('agent-host', logins.MONGO_AGENT_HOST_PASSWORD));
assert.ok(webSecrets.includes('JWT_SECRET'));
for (const name of ['WEB_ONLY', ...webSecrets]) assert.equal(host.environment[name], undefined);
for (const name of ['DOMAIN_CLIENT', 'DOMAIN_SERVER', ...Object.keys(shared)]) {
  assert.equal(host.environment[name], settings[name]);
}
for (const name of ['MONGO_ROOT_PASSWORD', 'MONGO_APP_PASSWORD']) {
  assert.equal(host.environment[name], undefined);
}
assert.ok(!host.volumes.some(({ target }) => target === '/app/.env'));
assert.ok(!host.volumes.some(({ source }) => source === 'librechat-data'));
for (const { environment } of [api, host]) {
  assert.equal(environment.USE_REDIS, 'true');
  assert.equal(environment.REDIS_PASSWORD, redis.environment.REDIS_PASSWORD);
}
assert.equal(api.environment.REDIS_KEY_PREFIX, host.environment.REDIS_KEY_PREFIX);

assert.deepEqual(secrets['agent-host-token'].environment, 'AGENT_HOST_TOKEN');
assert.equal(api.secrets.length, 1);
/* In its environment, which its copy of `node` keeps to itself. */
assert.equal(host.secrets, undefined);
assert.equal(host.environment.AGENT_HOST_TOKEN, settings.AGENT_HOST_TOKEN);
/* Compose stops a service before those it depends on. */
assert.equal(host.depends_on.api.condition, 'service_started');
assert.equal(host.stop_grace_period, '1m15s');

assert.deepEqual(mongodb.command, ['mongod', '--auth']);
assert.equal(setup.network_mode, 'service:mongodb');
assert.equal(setup.image, host.image);
assert.ok(existsSync(join(root, setup.command[1].replace('/app/', ''))));
assert.deepEqual(setup.environment, logins);
for (const { depends_on } of [api, host]) {
  assert.equal(depends_on['mongodb-logins'].condition, 'service_completed_successfully');
}

/* The page that people follow names addresses that exist. */
const [, block] = readFileSync(join(root, 'docs/agent-host.md'), 'utf8')
  .replaceAll('\r\n', '\n')
  .match(/```yaml\n([\s\S]*?)```/);
const { url, webUrl, tokenFile } = yaml.load(block).endpoints.agents.host;
assert.equal(new URL(url).port, host.environment.PORT);
assert.ok(services[new URL(url).hostname] && services[new URL(webUrl).hostname]);
assert.equal(new URL(webUrl).port, String(api.ports[0].target));
assert.equal(tokenFile, `/run/secrets/${api.secrets[0].source}`);

for (const name of [...Object.keys(logins), ...Object.keys(shared), 'REDIS_PASSWORD']) {
  assert.throws(() => configuration({ [name]: '' }), new RegExp(name));
}
console.log('Agent host Compose files: OK');
