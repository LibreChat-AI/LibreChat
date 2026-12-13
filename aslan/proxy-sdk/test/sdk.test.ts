import assert from 'node:assert/strict';
import test from 'node:test';
import { createAcquisitionPlan, ProvisioningClient, ProvisioningError } from '../src/index.js';
import type {
  AcquisitionPlan,
  FetchImpl,
  ProvisioningConfig,
  ResponseEnvelope,
} from '../src/index.js';

const BASE_URL = 'https://provisioning.unit.test';
const TOKEN = 'unit-test-reader-token';

function config(fetchImpl: FetchImpl, timeoutMs = 50): ProvisioningConfig {
  return { baseURL: BASE_URL, token: TOKEN, fetchImpl, timeoutMs };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const unusedFetch: FetchImpl = async () => {
  throw new Error('fetch should not be called');
};

test('configuration requires an explicit safe base URL and token', () => {
  assert.throws(
    () => new ProvisioningClient({ baseURL: '', token: TOKEN, fetchImpl: unusedFetch }),
    (error: unknown) =>
      error instanceof ProvisioningError && error.toJSON().code === 'invalid_config',
  );
  assert.throws(
    () => new ProvisioningClient({ baseURL: BASE_URL, token: '', fetchImpl: unusedFetch }),
    (error: unknown) =>
      error instanceof ProvisioningError && error.toJSON().code === 'invalid_config',
  );
  assert.throws(
    () =>
      new ProvisioningClient({
        baseURL: 'https://reader-placeholder@provisioning.unit.test',
        token: TOKEN,
        fetchImpl: unusedFetch,
      }),
    /without credentials/,
  );
  assert.throws(
    () => new ProvisioningClient({ ...config(unusedFetch), timeoutMs: 0 }),
    /positive integer/,
  );
});

test('methods use the required paths, query parameters, bodies, and headers', async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    calls.push({ url: input, init });
    return jsonResponse({ request: calls.length });
  };
  const client = new ProvisioningClient(config(fetchImpl));
  const selection = { country: 'us', city: 'austin' };

  assert.deepEqual(await client.providers(), {
    ok: true,
    status: 200,
    data: { request: 1 },
  });
  await client.discover('cities', selection, 'byteful');
  await client.options(selection, 'oxylabs');
  await client.resources('persona /+?');
  await client.operation('persona /+?', 'operation/id +?');
  const events = await client.events('persona /+?', 'resource/id +?');
  assert.deepEqual(events, { ok: true, status: 200, data: { request: 6 } });

  assert.equal(calls.length, 6);
  assert.deepEqual(
    calls.map((call) => call.init?.method),
    ['GET', 'POST', 'POST', 'GET', 'GET', 'GET'],
  );
  assert.equal(calls[0]?.url, `${BASE_URL}/tools/providers`);
  assert.equal(calls[1]?.url, `${BASE_URL}/tools/discovery`);
  assert.equal(calls[2]?.url, `${BASE_URL}/tools/options`);

  const resourcesURL = new URL(calls[3]!.url);
  assert.equal(resourcesURL.pathname, '/tools/resources');
  assert.equal(resourcesURL.searchParams.get('persona_id'), 'persona /+?');

  const operationURL = new URL(calls[4]!.url);
  assert.equal(operationURL.pathname, `/tools/operations/${encodeURIComponent('operation/id +?')}`);
  assert.equal(operationURL.searchParams.get('persona_id'), 'persona /+?');

  const eventsURL = new URL(calls[5]!.url);
  assert.equal(eventsURL.pathname, `/tools/events/${encodeURIComponent('resource/id +?')}`);
  assert.equal(eventsURL.searchParams.get('persona_id'), 'persona /+?');

  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)), {
    provider: 'byteful',
    field: 'cities',
    selection,
  });
  assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)), {
    provider: 'oxylabs',
    selection,
  });
  assert.equal(calls[0]?.init?.body, undefined);

  for (const call of calls) {
    const headers = new Headers(call.init?.headers);
    assert.equal(headers.get('accept'), 'application/json');
    assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.ok(call.init?.signal instanceof AbortSignal);
  }
  assert.equal(new Headers(calls[0]?.init?.headers).get('content-type'), null);
  assert.equal(new Headers(calls[1]?.init?.headers).get('content-type'), 'application/json');
  assert.equal(new Headers(calls[2]?.init?.headers).get('content-type'), 'application/json');
});

test('base URL paths are retained without rewriting endpoint encoding', async () => {
  let requestedURL = '';
  const fetchImpl: FetchImpl = async (input) => {
    requestedURL = input;
    return jsonResponse([]);
  };
  const client = new ProvisioningClient({
    ...config(fetchImpl),
    baseURL: `${BASE_URL}/sandbox/`,
  });

  await client.providers();
  assert.equal(requestedURL, `${BASE_URL}/sandbox/tools/providers`);
});

test('plan is exact, validated, pure, and never generates a key or performs I/O', () => {
  let requests = 0;
  const fetchImpl: FetchImpl = async () => {
    requests += 1;
    return jsonResponse({});
  };
  const client = new ProvisioningClient(config(fetchImpl));
  const selection = { country: 'us', nested: { product: 'residential' } };
  const input = {
    personaId: 'persona-1',
    resourceProvider: 'decodo',
    selection,
    idempotencyKey: 'stable-key',
    ignored: 'not-part-of-the-plan',
  } as AcquisitionPlan & { ignored: string };

  const plan = client.plan(input);
  assert.deepEqual(plan, {
    personaId: 'persona-1',
    resourceProvider: 'decodo',
    selection,
    idempotencyKey: 'stable-key',
  });
  assert.deepEqual(Object.keys(plan), [
    'personaId',
    'resourceProvider',
    'selection',
    'idempotencyKey',
  ]);
  assert.equal(plan.selection, selection);
  assert.equal(requests, 0);
  assert.deepEqual(createAcquisitionPlan(input), plan);
  assert.equal(requests, 0);

  for (const invalid of [
    { ...input, personaId: '' },
    { ...input, resourceProvider: 'unknown' },
    { ...input, selection: null },
    { ...input, idempotencyKey: ' ' },
  ]) {
    assert.throws(
      () => client.plan(invalid as AcquisitionPlan),
      (error: unknown) =>
        error instanceof ProvisioningError && error.toJSON().code === 'invalid_argument',
    );
  }
  assert.equal(requests, 0);
});

test('client surface has no acquisition or mutation methods', () => {
  const client = new ProvisioningClient(config(unusedFetch));
  const surface = client as unknown as Record<string, unknown>;
  for (const method of ['acquire', 'reconcile', 'lifecycle', 'bind', 'cleanup', 'verify']) {
    assert.equal(surface[method], undefined);
  }
});

test('HTTP failures expose only sanitized structured errors', async (context) => {
  const cases = [
    { status: 400, code: 'upstream_error' },
    { status: 401, code: 'unauthorized' },
    { status: 403, code: 'unauthorized' },
    { status: 404, code: 'not_found' },
    { status: 429, code: 'rate_limited' },
    { status: 500, code: 'upstream_unavailable' },
    { status: 502, code: 'upstream_unavailable' },
  ];

  for (const item of cases) {
    await context.test(`status ${item.status}`, async () => {
      const rawMessage = `raw upstream detail must not escape ${TOKEN}`;
      const fetchImpl: FetchImpl = async () =>
        jsonResponse({ code: 'raw_code', message: rawMessage }, item.status);
      const client = new ProvisioningClient(config(fetchImpl));
      const result = await client.providers();

      assert.equal(result.ok, false);
      if (result.ok) {
        return;
      }
      assert.deepEqual(Object.keys(result.error).sort(), ['code', 'message']);
      assert.equal(result.error.code, item.code);
      assert.equal(JSON.stringify(result).includes(rawMessage), false);
      assert.equal(JSON.stringify(result).includes(TOKEN), false);
      assert.equal(JSON.stringify(result).includes('raw_code'), false);
    });
  }
});

test('network, parsing, and timeout failures are sanitized', async (context) => {
  await context.test('network rejection', async () => {
    const fetchImpl: FetchImpl = async () => {
      throw new Error(`socket detail with ${TOKEN}`);
    };
    const result = await new ProvisioningClient(config(fetchImpl)).providers();
    assert.deepEqual(result, {
      ok: false,
      error: {
        code: 'provisioning_unavailable',
        message: 'The provisioning service could not be reached.',
      },
    });
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
  });

  await context.test('invalid JSON', async () => {
    const fetchImpl: FetchImpl = async () =>
      new Response('not-json raw upstream detail', { status: 200 });
    const result = await new ProvisioningClient(config(fetchImpl)).providers();
    assert.deepEqual(result, {
      ok: false,
      error: {
        code: 'invalid_upstream_response',
        message: 'The provisioning service returned an invalid response.',
      },
    });
  });

  await context.test('AbortSignal.timeout cancellation', async () => {
    const fetchImpl: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal == null) {
          reject(new Error('missing abort signal'));
          return;
        }
        const abort = () => reject(signal.reason);
        if (signal.aborted) {
          abort();
        } else {
          signal.addEventListener('abort', abort, { once: true });
        }
      });
    const result = await new ProvisioningClient(config(fetchImpl, 5)).providers();
    assert.deepEqual(result, {
      ok: false,
      error: { code: 'request_timeout', message: 'The provisioning request timed out.' },
    });
  });
});

test('successful supplier payloads remain unknown data without shape coercion', async () => {
  const payload = ['supplier-specific', { nested: true }];
  const fetchImpl: FetchImpl = async () => jsonResponse(payload, 201);
  const result: ResponseEnvelope = await new ProvisioningClient(config(fetchImpl)).providers();
  assert.deepEqual(result, { ok: true, status: 201, data: payload });
});
