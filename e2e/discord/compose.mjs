import test from 'node:test';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

test('renders release and source Discord Compose configs and handles signed ping', async () => {
  const root = resolve(import.meta.dirname, '../..');
  const dir = await mkdtemp(join(tmpdir(), 'discord-compose-'));
  const keys = generateKeyPairSync('ed25519');
  const env = {
    ...process.env,
    UID: '1000',
    GID: '1000',
    PORT: '3080',
    DISCORD_SERVICE_TOKEN: randomBytes(32).toString('hex'),
    TEST_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
  };
  const nodeImage = env.DISCORD_TEST_NODE_IMAGE ?? 'docker.io/library/node:24.22.3-alpine';
  const gatewayImage = env.DISCORD_TEST_GATEWAY_IMAGE;
  const override = join(dir, 'test.yml');
  const args = [
    'compose',
    '--project-name',
    'discord-test-' + randomBytes(6).toString('hex'),
    '--project-directory',
    root,
    '-f',
    join(root, 'docker-compose.discord.yml'),
    '-f',
    override,
    '--profile',
    'discord',
  ];
  const compose = (...cmd) =>
    execFileSync('docker', [...args, ...cmd], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let started = false;
  try {
    for (const file of [
      'docker-compose.yml',
      'docker-compose.discord.yml',
      'docker-compose.discord-build.yml',
      '.env.example',
    ]) {
      await copyFile(join(root, file), join(dir, file));
    }
    await copyFile(join(root, '.env.example'), join(dir, '.env'));
    const render = (source, tag) =>
      JSON.parse(
        execFileSync(
          'docker',
          [
            'compose',
            '--env-file',
            '.env.example',
            '-f',
            'docker-compose.yml',
            '-f',
            'docker-compose.discord.yml',
            ...(source ? ['-f', 'docker-compose.discord-build.yml'] : []),
            '--profile',
            'discord',
            'config',
            '--format',
            'json',
          ],
          {
            cwd: dir,
            env: { ...env, LIBRECHAT_IMAGE_TAG: tag },
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        ),
      ).services;
    const release = render(false, 'v1.2.3');
    assert.equal(release.api.image, 'ghcr.io/librechat-ai/librechat:v1.2.3');
    assert.equal(
      release['discord-gateway'].image,
      'ghcr.io/librechat-ai/librechat-channel-gateway:v1.2.3',
    );
    assert.equal(release['discord-gateway'].depends_on.api.condition, 'service_healthy');
    assert.equal(release['discord-gateway'].read_only, true);
    assert.deepEqual(release['discord-gateway'].cap_drop, ['ALL']);
    assert.ok(release['discord-gateway'].security_opt?.includes('no-new-privileges:true'));
    assert.equal(release['discord-gateway'].init, true);
    assert.equal(release['discord-gateway'].environment.CHANNEL_PROVIDER, 'discord');
    assert.equal(release['discord-gateway'].environment.SLACK_APP_TOKEN, undefined);
    assert.equal(release['discord-gateway'].environment.CHANNEL_SERVICE_TOKEN, undefined);
    assert.deepEqual(release['discord-gateway'].ports, [
      {
        mode: 'ingress',
        host_ip: '127.0.0.1',
        target: 8080,
        published: '3082',
        protocol: 'tcp',
      },
    ]);
    const localBuild = render(true, 'v1.2.3');
    assert.equal(localBuild.api.image, 'librechat-discord-api:local');
    assert.equal(localBuild.api.pull_policy, 'build');
    assert.equal(localBuild['discord-gateway'].image, 'librechat-discord-gateway:local');
    assert.equal(localBuild['discord-gateway'].pull_policy, 'build');
    assert.equal(
      localBuild['discord-gateway'].build.dockerfile,
      'packages/channel-gateway/Dockerfile',
    );

    const gatewayOverride = gatewayImage
      ? `    image: ${JSON.stringify(gatewayImage)}
    pull_policy: never`
      : `    image: ${JSON.stringify(nodeImage)}
    volumes:
      - ./packages/channel-gateway/dist/main.cjs:/test/main.cjs:ro
    command: [node, /test/main.cjs]
    environment:
      PORT: 8080
      LISTEN_HOST: 0.0.0.0`;
    await writeFile(
      override,
      `services:
  api:
    image: ${JSON.stringify(nodeImage)}
    environment:
      - TEST_PUBLIC_KEY
      - DISCORD_SERVICE_TOKEN
    volumes: !override
      - ./e2e/discord/control.mjs:/test/control.mjs:ro
    command: [node, /test/control.mjs]
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3080/readyz').then(r=>process.exit(r.ok?0:1))"]
      interval: 1s
      timeout: 2s
      start_period: 0s
      retries: 20
  discord-gateway:
${gatewayOverride}
    ports: !override
      - "127.0.0.1::8080"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/readyz').then(r=>process.exit(r.ok?0:1))"]
      interval: 1s
      timeout: 2s
      retries: 20
`,
    );
    const service = JSON.parse(compose('config', '--format', 'json')).services['discord-gateway'];
    assert.equal(service.environment.CHANNEL_PROVIDER, 'discord');
    assert.equal(service.environment.SLACK_APP_TOKEN, undefined);
    assert.equal(service.environment.CHANNEL_SERVICE_TOKEN, undefined);
    started = true;
    compose('up', '--detach', '--wait', '--wait-timeout', '45');
    const address = 'http://' + compose('port', 'discord-gateway', '8080').trim();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type: 1, application_id: '123' });
    const invalid = await fetch(address + '/discord/123/interactions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature-timestamp': timestamp,
        'x-signature-ed25519': '00'.repeat(64),
      },
      body,
    });
    assert.equal(invalid.status, 401);
    const signature = sign(null, Buffer.from(timestamp + body), keys.privateKey).toString('hex');
    const response = await fetch(address + '/discord/123/interactions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature-timestamp': timestamp,
        'x-signature-ed25519': signature,
      },
      body,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { type: 1 });
  } catch (error) {
    if (started) {
      try {
        console.error(compose('logs', '--no-color', '--tail', '50'));
      } catch (logError) {
        console.error('Failed to read compose logs:', logError);
      }
    }
    throw error;
  } finally {
    if (started) {
      try {
        compose('down', '--volumes', '--remove-orphans');
      } catch (downError) {
        console.error('Failed to tear down compose project:', downError);
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
});
