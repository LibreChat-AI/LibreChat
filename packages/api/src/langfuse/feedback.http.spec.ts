import { once } from 'node:events';
import { createServer } from 'node:http';
import { FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { SendFeedbackScoreParams } from './feedback';

const path = '/api/public/scores';
const traceId = '86d413435f8b0d7f32d4d010ce769e2e';
const scoreId = 'fixture-channel/score';
const timestamp = '2026-10-01T23:59:00.000Z';
const centralProject = 'fixture-central-project';
const centralPublic = 'fixture-central-public';
const centralSecret = 'fixture-central-secret';
const tenantPublic = 'fixture-tenant-public';
const tenantSecret = 'fixture-tenant-secret';
const headers = { 'X-Fixture-Gateway': 'fixture-gateway', aUtHoRiZaTiOn: 'Bearer fixture-proxy' };
const feedback = { rating: 'thumbsUp', tag: 'fixture-tag', text: 'fixture-private-text' } as const;
const upstreamBody = 'fixture-private-upstream-error';

function basic(publicKey: string, secret: string) {
  return `Basic ${Buffer.from(`${publicKey}:${secret}`).toString('base64')}`;
}

async function listen(authorization: string) {
  const requests: Array<{
    method: string | undefined;
    path: string | undefined;
    authorization: string[] | undefined;
    gateway: string | undefined;
    contentType: string | undefined;
    body: string;
  }> = [];
  let status = 204;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      method: req.method,
      path: req.url,
      authorization: req.headersDistinct.authorization,
      gateway: req.headers['x-fixture-gateway']?.toString(),
      contentType: req.headers['content-type'],
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.statusCode = req.headers.authorization === authorization ? status : 401;
    res.end(res.statusCode === 204 ? undefined : upstreamBody);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    setStatus: (value: number) => {
      status = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

const centralAuth = basic(centralPublic, centralSecret);
const tenantAuth = basic(tenantPublic, tenantSecret);
let central: Awaited<ReturnType<typeof listen>>;
let tenant: Awaited<ReturnType<typeof listen>>;
let config: AppConfig;
let sender: typeof import('./feedback').sendFeedbackScore;
let destinations: typeof import('./destinations').getLangfuseTraceDestinationIds;
let logger: typeof import('@librechat/data-schemas').logger;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  central = await listen(centralAuth);
  tenant = await listen(tenantAuth);
  env = process.env;
  process.env = { ...env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('LANGFUSE_')) delete process.env[key];
  }
  Object.assign(process.env, {
    CREDS_KEY: 'a'.repeat(64),
    TENANT_ISOLATION_STRICT: 'true',
    LANGFUSE_TRACING_ENABLED: 'true',
    LANGFUSE_TRACING_ENVIRONMENT: 'fixture',
    LANGFUSE_PUBLIC_KEY: centralPublic,
    LANGFUSE_SECRET_KEY: centralSecret,
    LANGFUSE_PROJECT_ID: centralProject,
    LANGFUSE_BASE_URL: central.url,
    LANGFUSE_FANOUT_ENABLED: 'true',
    LANGFUSE_FANOUT_COLLECTOR_URL: central.url,
    LANGFUSE_FANOUT_TENANT_DESTINATIONS: `eu=${tenant.url}`,
  });
  // Credentials and score environment are captured at module load.
  const schemas = await import('@librechat/data-schemas');
  logger = schemas.logger;
  ({ sendFeedbackScore: sender } = await import('./feedback'));
  ({ getLangfuseTraceDestinationIds: destinations } = await import('./destinations'));
  config = {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    langfuse: {
      enabled: true,
      destination: 'eu',
      projectId: 'fixture-tenant-project',
      publicKey: tenantPublic,
      secretKey: schemas.encryptV3(tenantSecret),
      headers,
      privacy: { mode: 'metricsOnly' },
    },
  };
});

beforeEach(() => {
  central.requests.length = 0;
  tenant.requests.length = 0;
  central.setStatus(204);
  tenant.setStatus(204);
});

afterAll(async () => {
  if (env) process.env = env;
  await Promise.all([central?.close(), tenant?.close()]);
});

function send(params: Partial<SendFeedbackScoreParams> = {}) {
  return sender({
    traceId,
    scoreId,
    scoreTimestamp: timestamp,
    observationId: 'fixture-observation',
    sampled: true,
    feedback,
    metadata: { sender: 'Fixture Sender', endpoint: 'agents' },
    appConfig: config,
    signal: AbortSignal.timeout(5_000),
    ...params,
  });
}

const minimized = {
  id: scoreId,
  timestamp,
  traceId,
  name: 'user-feedback',
  value: 1,
  dataType: 'BOOLEAN',
  metadata: { endpoint: 'agents', rating: 'thumbsUp' },
  observationId: 'fixture-observation',
  environment: 'fixture',
};

it('keeps the wire payload minimized and the identity stable through a partial failure, retry, and removal', async () => {
  const failures = jest.spyOn(logger, 'error').mockImplementation(() => logger);
  central.setStatus(503);
  const destinationIds = await destinations(config, traceId, true);
  expect(destinationIds).toHaveLength(2);

  await expect(send({ destinationIds })).rejects.toThrow(
    /^langfuse central feedback score create failed: HTTP 503$/,
  );
  expect(failures.mock.calls).toEqual([
    ['[langfuse] central feedback score create failed: HTTP 503'],
  ]);
  for (const [receiver, authorization] of [
    [central, centralAuth],
    [tenant, tenantAuth],
  ] as const) {
    expect(receiver.requests).toEqual([
      {
        method: 'POST',
        path,
        authorization: [authorization],
        gateway: undefined,
        contentType: 'application/json',
        body: expect.any(String),
      },
    ]);
    expect(JSON.parse(receiver.requests[0].body)).toEqual(minimized);
  }

  central.setStatus(204);
  await send({ destinationIds });
  await send({ destinationIds, feedback: null });
  for (const [receiver, authorization] of [
    [central, centralAuth],
    [tenant, tenantAuth],
  ] as const) {
    expect(receiver.requests).toEqual([
      receiver.requests[0],
      receiver.requests[0],
      {
        method: 'DELETE',
        path: `${path}/fixture-channel%2Fscore`,
        authorization: [authorization],
        gateway: undefined,
        contentType: undefined,
        body: '',
      },
    ]);
  }
});

it('keeps the original project restriction when the tenant project changes on the same origin', async () => {
  const destinationIds = await destinations(config, traceId, true);
  expect(destinationIds).toHaveLength(2);
  await send({
    destinationIds,
    appConfig: { ...config, langfuse: { ...config.langfuse, projectId: 'fixture-replacement' } },
  });
  expect(tenant.requests).toEqual([]);
  expect(central.requests).toEqual([
    expect.objectContaining({
      method: 'POST',
      path,
      authorization: [centralAuth],
    }),
  ]);

  await send({ destinationIds, centralTraceExportEnabled: false });
  expect(central.requests).toHaveLength(1);
  expect(tenant.requests).toEqual([
    expect.objectContaining({
      method: 'POST',
      path,
      authorization: [tenantAuth],
    }),
  ]);
  expect(JSON.parse(tenant.requests[0].body)).toEqual(minimized);
});

it('allows full feedback and the configured gateway header at a single origin without overriding Basic auth', async () => {
  process.env.LANGFUSE_FANOUT_TENANT_DESTINATIONS = `eu=${central.url}`;
  try {
    await send({
      appConfig: { ...config, langfuse: { enabled: false, privacy: { mode: 'full' }, headers } },
    });
  } finally {
    process.env.LANGFUSE_FANOUT_TENANT_DESTINATIONS = `eu=${tenant.url}`;
  }
  expect(tenant.requests).toEqual([]);
  expect(central.requests).toEqual([
    {
      method: 'POST',
      path,
      authorization: [centralAuth],
      gateway: 'fixture-gateway',
      contentType: 'application/json',
      body: expect.any(String),
    },
  ]);
  expect(JSON.parse(central.requests[0].body)).toEqual({
    ...minimized,
    comment: 'fixture-tag: fixture-private-text',
    metadata: { ...minimized.metadata, sender: 'Fixture Sender', tag: 'fixture-tag' },
  });
});
