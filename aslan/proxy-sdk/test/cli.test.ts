import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../src/cli.js';
import type { FetchImpl } from '../src/index.js';

const ENV = {
  PROVISIONING_BASE_URL: 'https://provisioning.unit.test',
  PROVISIONING_READER_TOKEN: 'unit-test-reader-token',
};

function capture() {
  let value = '';
  return {
    write(text: string) {
      value += text;
      return true;
    },
    text() {
      return value;
    },
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('help explains every command and the read-only/plan-only boundary without configuration', async () => {
  const stdout = capture();
  const stderr = capture();
  let requests = 0;
  const fetchImpl: FetchImpl = async () => {
    requests += 1;
    return jsonResponse({});
  };

  const exit = await runCli(['--help'], { env: {}, stdout, stderr, fetchImpl });
  assert.equal(exit, 0);
  assert.equal(stderr.text(), '');
  assert.equal(requests, 0);
  for (const command of [
    'providers',
    'discover',
    'options',
    'resources',
    'operation',
    'events',
    'plan',
  ]) {
    assert.match(stdout.text(), new RegExp(`\\b${command}\\b`));
  }
  for (const option of [
    '--provider',
    '--field',
    '--selection',
    '--persona',
    '--operation',
    '--resource',
    '--key',
    '--json',
  ]) {
    assert.match(stdout.text(), new RegExp(option));
  }
  assert.match(stdout.text(), /read-only and plan only/);
  assert.match(stdout.text(), /native acquire_proxy/);
  assert.match(stdout.text(), /performs no network I\/O/);
  assert.match(stdout.text(), /PROVISIONING_BASE_URL/);
  assert.match(stdout.text(), /PROVISIONING_READER_TOKEN/);
  assert.match(stdout.text(), /no interactive prompts/);
});

test('built CLI entry point executes --help', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--help'], {
    encoding: 'utf8',
    env: {},
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /read-only and plan only/);
  assert.match(result.stdout, /native acquire_proxy/);
});

interface CommandCase {
  readonly args: readonly string[];
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly persona?: string;
  readonly body?: unknown;
}

const commandCases: readonly CommandCase[] = [
  {
    args: ['providers', '--json'],
    method: 'GET',
    path: '/tools/providers',
  },
  {
    args: [
      'discover',
      '--provider',
      'byteful',
      '--field',
      'cities',
      '--selection',
      '{"country":"us"}',
      '--json',
    ],
    method: 'POST',
    path: '/tools/discovery',
    body: { provider: 'byteful', field: 'cities', selection: { country: 'us' } },
  },
  {
    args: ['options', '--provider', 'oxylabs', '--selection', '{"country":"gb"}', '--json'],
    method: 'POST',
    path: '/tools/options',
    body: { provider: 'oxylabs', selection: { country: 'gb' } },
  },
  {
    args: ['resources', '--persona', 'persona one', '--json'],
    method: 'GET',
    path: '/tools/resources',
    persona: 'persona one',
  },
  {
    args: ['operation', '--persona', 'persona one', '--operation', 'op/1', '--json'],
    method: 'GET',
    path: '/tools/operations/op%2F1',
    persona: 'persona one',
  },
  {
    args: ['events', '--persona', 'persona one', '--resource', 'resource/1', '--json'],
    method: 'GET',
    path: '/tools/events/resource%2F1',
    persona: 'persona one',
  },
];

test('every read-only CLI command emits JSON and uses only its expected request', async (context) => {
  for (const item of commandCases) {
    await context.test(item.args[0]!, async () => {
      const stdout = capture();
      const stderr = capture();
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const fetchImpl: FetchImpl = async (input, init) => {
        calls.push({ url: input, init });
        return jsonResponse({ fixture: item.args[0] });
      };

      const exit = await runCli(item.args, { env: ENV, stdout, stderr, fetchImpl });
      assert.equal(exit, 0);
      assert.equal(stderr.text(), '');
      assert.deepEqual(JSON.parse(stdout.text()), {
        ok: true,
        status: 200,
        data: { fixture: item.args[0] },
      });
      assert.equal(calls.length, 1);

      const call = calls[0]!;
      const url = new URL(call.url);
      assert.equal(call.init?.method, item.method);
      assert.equal(url.pathname, item.path);
      assert.equal(url.searchParams.get('persona_id'), item.persona ?? null);
      if (item.body === undefined) {
        assert.equal(call.init?.body, undefined);
      } else {
        assert.deepEqual(JSON.parse(String(call.init?.body)), item.body);
      }
    });
  }
});

test('CLI plan is exact and offline and does not require reader configuration', async () => {
  const stdout = capture();
  const stderr = capture();
  let requests = 0;
  const fetchImpl: FetchImpl = async () => {
    requests += 1;
    return jsonResponse({});
  };

  const exit = await runCli(
    [
      'plan',
      '--provider',
      'decodo',
      '--persona',
      'persona-1',
      '--selection',
      '{"country":"us"}',
      '--key',
      'stable-key',
      '--json',
    ],
    { env: {}, stdout, stderr, fetchImpl },
  );

  assert.equal(exit, 0);
  assert.equal(stderr.text(), '');
  assert.equal(requests, 0);
  assert.deepEqual(JSON.parse(stdout.text()), {
    personaId: 'persona-1',
    resourceProvider: 'decodo',
    selection: { country: 'us' },
    idempotencyKey: 'stable-key',
  });
});

test('CLI usage and configuration failures are predictable and offline', async (context) => {
  const cases = [
    {
      name: 'missing configuration',
      args: ['providers', '--json'],
      env: {},
      code: 'invalid_config',
    },
    {
      name: 'unknown acquisition command',
      args: ['acquire', '--json'],
      env: ENV,
      code: 'invalid_usage',
    },
    {
      name: 'invalid selection',
      args: ['options', '--provider', 'byteful', '--selection', 'not-json', '--json'],
      env: ENV,
      code: 'invalid_usage',
    },
    {
      name: 'missing plan key',
      args: [
        'plan',
        '--provider',
        'byteful',
        '--persona',
        'persona-1',
        '--selection',
        '{}',
        '--json',
      ],
      env: {},
      code: 'invalid_usage',
    },
  ];

  for (const item of cases) {
    await context.test(item.name, async () => {
      const stdout = capture();
      const stderr = capture();
      let requests = 0;
      const fetchImpl: FetchImpl = async () => {
        requests += 1;
        return jsonResponse({});
      };
      const exit = await runCli(item.args, { env: item.env, stdout, stderr, fetchImpl });

      assert.equal(exit, 2);
      assert.equal(stdout.text(), '');
      assert.equal(requests, 0);
      const diagnostic = JSON.parse(stderr.text()) as { error: { code: string; message: string } };
      assert.equal(diagnostic.error.code, item.code);
      assert.equal(typeof diagnostic.error.message, 'string');
    });
  }
});

test('CLI service diagnostics cannot leak upstream text or reader credentials', async () => {
  const stdout = capture();
  const stderr = capture();
  const rawMessage = `private upstream response ${ENV.PROVISIONING_READER_TOKEN}`;
  const fetchImpl: FetchImpl = async () =>
    jsonResponse({ message: rawMessage, credential: ENV.PROVISIONING_READER_TOKEN }, 502);

  const exit = await runCli(['providers', '--json'], {
    env: ENV,
    stdout,
    stderr,
    fetchImpl,
  });

  assert.equal(exit, 1);
  assert.equal(stdout.text(), '');
  assert.deepEqual(JSON.parse(stderr.text()), {
    error: {
      code: 'upstream_unavailable',
      message: 'The provisioning service is unavailable.',
    },
  });
  assert.equal(stderr.text().includes(rawMessage), false);
  assert.equal(stderr.text().includes(ENV.PROVISIONING_READER_TOKEN), false);
});
