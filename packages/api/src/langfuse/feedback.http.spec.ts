import { once } from 'node:events';
import { createServer } from 'node:http';
import { FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { SendFeedbackScoreParams } from './feedback';

type Export = typeof import('./feedback').exportBrowserFeedback;
type Read = Parameters<Export>[2];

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
  let location: string | undefined;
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
    if (location) res.setHeader('Location', location);
    res.end(res.statusCode === 204 ? undefined : upstreamBody);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP server');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    setStatus: (value: number, redirect?: string) => {
      status = value;
      location = redirect;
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
let browser: Export;
let traceFor: typeof import('./trace').traceIdForMessage;
let tenants: typeof import('@librechat/data-schemas').tenantStorage;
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
  tenants = schemas.tenantStorage;
  ({ sendFeedbackScore: sender, exportBrowserFeedback: browser } = await import('./feedback'));
  ({ traceIdForMessage: traceFor } = await import('./trace'));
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

describe('browser feedback export', () => {
  const user = { id: 'owner', tenantId: 'tenant-a' };
  const feedback = {
    rating: 'thumbsDown',
    tag: 'other',
    text: 'browser-private-canary',
  } satisfies NonNullable<Parameters<Export>[1]['feedback']>;

  async function message(): Promise<Parameters<Export>[1]> {
    return {
      messageId: 'failed-response',
      conversationId: 'conversation',
      isCreatedByUser: false,
      feedback,
      langfuseRunId: 'original-run',
      langfuseSampled: true,
      langfuseCentralTraceExportEnabled: true,
      langfuseDestinationIds: await destinations(config, traceId, true),
    };
  }

  function submit(
    row: Parameters<Export>[1],
    read: Read,
    admission = config,
    tenantId = user.tenantId,
    retentionDeadline?: Date,
    stored: Parameters<Export>[4] = async () => row,
  ): Promise<void> {
    return tenants.run({ tenantId }, () =>
      browser({ user, config: admission }, row, read, retentionDeadline, stored),
    );
  }

  it('leaves no withdrawn feedback behind when an earlier export is still running', async () => {
    const row = await message();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let current = row;
    const stored: Parameters<Export>[4] = async () => current;
    const slow = async () => {
      await gate;
      return config;
    };

    const first = submit(row, slow, config, user.tenantId, undefined, stored);
    current = { ...row, feedback: undefined };
    const second = submit(current, async () => config, config, user.tenantId, undefined, stored);
    release();
    await Promise.all([first, second]);

    for (const sink of [central, tenant]) {
      expect(sink.requests.map(({ method }) => method)).toEqual(['DELETE', 'DELETE']);
    }
  });

  it('gives up on a stalled export and runs the next one', async () => {
    const row = await message();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    jest.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => timeout(50));
    const warnings = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    const stalled = submit(row, () => new Promise<never>(() => undefined));
    const next = submit(row, async () => config);
    await Promise.all([stalled, next]);

    expect(warnings).toHaveBeenCalledTimes(1);
    expect(central.requests.map(({ method }) => method)).toEqual(['POST']);
  });

  it('withholds when strict policy is missing, fails, or declares protection, then recovers', async () => {
    const row = await message();
    const protectedConfig: AppConfig = {
      ...config,
      config: {
        ...config.config,
        outputProtection: {
          version: 1,
          assistantText: { starterPatterns: [], customPatterns: [], timeoutMs: 5_000 },
        },
      },
    };
    const read = jest
      .fn<ReturnType<Read>, Parameters<Read>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error(feedback.text))
      .mockResolvedValueOnce(protectedConfig)
      .mockResolvedValueOnce({ ...config, filters: { feedback: { pii: { action: 'audit' } } } })
      .mockResolvedValue(config);

    await submit(row, read);
    await submit(row, read);
    await submit(row, read);
    await submit(row, read);
    await submit(row, read, protectedConfig);
    expect(read).toHaveBeenCalledTimes(4);
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: user.id,
        tenantId: user.tenantId,
        failClosed: true,
        skipRuntimeAugmentation: true,
      }),
    );
    expect(central.requests).toEqual([]);
    expect(tenant.requests).toEqual([]);

    await submit(row, read);
    for (const sink of [central, tenant]) {
      expect(sink.requests).toHaveLength(1);
      expect(JSON.parse(sink.requests[0].body)).toMatchObject({
        traceId: traceFor('original-run'),
        value: 0,
      });
      expect(sink.requests[0].body).not.toContain(feedback.text);
    }
  });

  it('never resolves policy for legacy routing, an expired source, or the wrong tenant', async () => {
    const row = await message();
    const read = jest.fn(async () => config);
    await submit({ ...row, langfuseSampled: undefined }, read);
    await submit({ ...row, langfuseDestinationIds: undefined }, read);
    await submit({ ...row, langfuseDestinationIds: [] }, read);
    await submit({ ...row, langfuseCentralTraceExportEnabled: undefined }, read);
    await submit({ ...row, feedback: undefined, langfuseDestinationIds: undefined }, read);
    await submit({ ...row, isUserSubmitted: true }, read);
    await submit({ ...row, feedback: { rating: 'thumbsDown', tag: 'unverified-tag' } }, read);
    await submit({ ...row, expiredAt: new Date(0) }, read);
    await submit(row, read, config, 'tenant-b');
    await submit(row, read, config, user.tenantId, new Date(0));
    await submit(row, read, config, user.tenantId, new Date(Date.now() + 60_000));
    expect(read).not.toHaveBeenCalled();
    expect(central.requests).toEqual([]);
    expect(tenant.requests).toEqual([]);
  });

  it('honors central opt-out and never sends to a replacement project, even for a delete', async () => {
    const row = { ...(await message()), langfuseCentralTraceExportEnabled: false };
    const replaced: AppConfig = {
      ...config,
      langfuse: { ...config.langfuse, projectId: 'replacement' },
    };
    await submit({ ...row, feedback: undefined }, async () => replaced);
    expect(central.requests).toEqual([]);
    expect(tenant.requests).toEqual([]);

    await submit(row, async () => config);
    await submit({ ...row, feedback: undefined }, async () => config);
    expect(central.requests).toEqual([]);
    expect(tenant.requests.map(({ method }) => method)).toEqual(['POST', 'DELETE']);
  });

  it('deletes a sent score after the deployment stopped exporting protected feedback', async () => {
    const row = await message();
    const stopped: AppConfig = {
      ...config,
      filters: { feedback: { pii: { action: 'audit' } } },
    };
    await submit(row, async () => config);
    await submit(row, async () => stopped, stopped);
    await submit({ ...row, feedback: undefined }, async () => stopped, stopped);
    for (const sink of [central, tenant]) {
      expect(sink.requests.map(({ method }) => method)).toEqual(['POST', 'DELETE']);
    }
  });

  it('does not follow a score redirect outside the recorded project', async () => {
    const row = { ...(await message()), langfuseCentralTraceExportEnabled: false };
    tenant.setStatus(307, `${central.url}${path}`);
    await submit(row, async () => config);
    expect(tenant.requests).toHaveLength(1);
    expect(central.requests).toEqual([]);
  });
});
