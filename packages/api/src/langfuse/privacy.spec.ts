import { z } from 'zod';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tool } from '@langchain/core/tools';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import { traceIdForMessage } from './trace';

const gateway = process.env.SDK_PRIVACY_TEST_GATEWAY;
const tracePath = '/api/public/otel/v1/traces';
const mediaPath = '/api/public/media';
const uploadPath = '/fixture-upload';
const attachment = Buffer.from('synthetic privacy attachment 5d1c');
const base64 = attachment.toString('base64');
const uri = `data:text/plain;base64,${base64}`;
// Langfuse uses the first 22 URL-safe characters of the content hash as the media ID.
const mediaId = createHash('sha256').update(attachment).digest('base64url').slice(0, 22);
const markers = {
  user: 'privacy-user-5d1c',
  toolArgs: 'privacy-tool-args-5d1c',
  toolOutput: 'privacy-tool-output-5d1c',
  answer: 'privacy-answer-5d1c',
};

const payload = z.object({
  resourceSpans: z.array(
    z.object({
      scopeSpans: z.array(z.object({ spans: z.array(z.object({ traceId: z.string() })) })),
    }),
  ),
});

async function listen(reply: (route: string) => [number, string?]) {
  const requests: { route: string; body: Buffer; encoding?: string; contentType?: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const route = `${req.method} ${req.url}`;
    requests.push({
      route,
      body: Buffer.concat(chunks),
      encoding: req.headers['content-encoding'],
      contentType: req.headers['content-type'],
    });
    const [status, body] = reply(route);
    if (body != null) res.setHeader('Content-Type', 'application/json');
    res.writeHead(status).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}

describe('Langfuse privacy over SDK HTTP', () => {
  jest.setTimeout(60_000);

  let ingress: Awaited<ReturnType<typeof listen>>;
  let storage: Awaited<ReturnType<typeof listen>>;
  let env: NodeJS.ProcessEnv;
  let agents: typeof import('@librechat/agents');
  let messages: typeof import('@librechat/agents/langchain/messages');
  let buildConfig: typeof import('./config').buildLangfuseConfig;

  beforeAll(async () => {
    env = process.env;
    process.env = { ...env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('LANGFUSE_') || key.startsWith('OTEL_')) delete process.env[key];
    }
    delete process.env.TENANT_ISOLATION_STRICT;
    if (gateway != null) process.env.CREDS_KEY = 'a'.repeat(64);

    storage = await listen((route) => (route === `PUT ${uploadPath}` ? [200] : [404]));
    ingress = await listen((route) => {
      switch (route) {
        case `POST ${tracePath}`:
          return [200, '{}'];
        case `POST ${mediaPath}`:
          return [201, JSON.stringify({ mediaId, uploadUrl: `${storage.url}${uploadPath}` })];
        case `PATCH ${mediaPath}/${mediaId}`:
          return [204];
        default:
          return [404];
      }
    });

    // The runtime can initialize a default exporter at import time.
    agents = await import('@librechat/agents');
    messages = await import('@librechat/agents/langchain/messages');
    ({ buildLangfuseConfig: buildConfig } = await import('./config'));
    Object.assign(process.env, {
      LANGFUSE_PUBLIC_KEY: 'pk-privacy-contract',
      LANGFUSE_SECRET_KEY: 'sk-privacy-contract',
      LANGFUSE_BASE_URL: ingress.url,
      LANGFUSE_MEDIA_UPLOAD_ENABLED: 'true',
      LANGFUSE_FORCE_FLUSH_ON_DISPOSE: 'true',
    });
  });

  beforeEach(() => {
    ingress.requests.length = 0;
    storage.requests.length = 0;
  });

  afterAll(async () => {
    process.env = env;
    await Promise.all([ingress?.close(), storage?.close()]);
  });

  async function exportRun(runId: string, config: ReturnType<typeof buildConfig>, prompt: string) {
    const echo = tool(async ({ text }) => `${markers.toolOutput}:${text}`, {
      name: 'echo',
      description: 'Echoes text for the privacy contract test.',
      schema: z.object({ text: z.string() }),
    });
    const { Run, Providers } = agents;
    const run = await Run.create({
      runId,
      graphConfig: {
        type: 'standard',
        agents: [
          {
            agentId: 'privacy-agent',
            name: 'Privacy Agent',
            provider: Providers.OPENAI,
            clientOptions: {
              modelName: 'gpt-4o-mini',
              apiKey: 'test-key',
              configuration: { baseURL: ingress.url },
            },
            maxContextTokens: 8000,
            tools: [echo],
          },
        ],
      },
      langfuse: config,
      returnContent: true,
    });
    if (!run.Graph) throw new Error('Test graph was not initialized');
    run.Graph.overrideTestModel(
      [`${markers.answer} using the tool.`, `${markers.answer} done.`],
      1,
      [{ id: 'call_echo', name: 'echo', args: { text: markers.toolArgs }, type: 'tool_call' }],
    );
    // Runtime disposal force-flushes both pending span exports and media uploads.
    await run.processStream(
      { messages: [new messages.HumanMessage(prompt)] },
      { configurable: { thread_id: 'privacy-thread', user_id: 'user-privacy' }, version: 'v2' },
    );
  }

  it.each(['full', 'metricsOnly'] as const)('enforces %s at the HTTP boundary', async (mode) => {
    const runId = `privacy-http-${mode}`;
    const traceId = traceIdForMessage(runId);
    const config = buildConfig({
      runId,
      appConfig: { langfuse: { privacy: { mode } } } as AppConfig,
      user: { id: 'user-privacy' },
    });
    expect(config.baseUrl).toBe(ingress.url);
    await exportRun(runId, config, `${markers.user} ${uri}`);

    const traces = ingress.requests.filter((req) => req.route === `POST ${tracePath}`);
    const bodies = traces.map(({ body, encoding, contentType }) => {
      expect(contentType).toBe('application/json');
      expect([undefined, 'gzip']).toContain(encoding);
      return (encoding === 'gzip' ? gunzipSync(body) : body).toString('utf8');
    });
    const spans = bodies.flatMap((body) =>
      payload
        .parse(JSON.parse(body))
        .resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)),
    );
    expect(spans).toEqual(expect.arrayContaining([expect.objectContaining({ traceId })]));

    const exported = bodies.join('\n');
    const media = ingress.requests.filter((req) => req.route !== `POST ${tracePath}`);
    if (mode === 'full') {
      for (const marker of Object.values(markers)) expect(exported).toContain(marker);
      expect(exported).toContain(`@@@langfuseMedia:type=text/plain|id=${mediaId}|`);
      expect(media.map(({ route }) => route)).toEqual(
        expect.arrayContaining([`POST ${mediaPath}`, `PATCH ${mediaPath}/${mediaId}`]),
      );
      expect(storage.requests).toContainEqual(
        expect.objectContaining({ route: `PUT ${uploadPath}`, body: attachment }),
      );
    } else {
      for (const marker of [...Object.values(markers), base64, mediaId, '@@@langfuseMedia:']) {
        expect(exported).not.toContain(marker);
      }
      expect(media.map(({ route }) => route)).toEqual([]);
      expect(storage.requests.map(({ route }) => route)).toEqual([]);
    }
  });

  if (gateway != null) {
    async function collectorConfig(runId: string, mode: 'full' | 'metricsOnly', central = true) {
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(gateway ?? '')) {
        throw new Error('Expected a synthetic loopback gateway');
      }
      Object.assign(process.env, {
        LANGFUSE_FANOUT_ENABLED: 'true',
        LANGFUSE_FANOUT_COLLECTOR_URL: gateway,
        LANGFUSE_FANOUT_TENANT_DESTINATIONS: `eu=${gateway}`,
      });
      const { encryptV3 } = await import('@librechat/data-schemas');
      return buildConfig({
        runId,
        tenantId: 'privacy-tenant',
        centralTraceExportEnabled: central,
        appConfig: {
          langfuse: {
            enabled: true,
            destination: 'eu',
            publicKey: 'pk-test-eu',
            secretKey: encryptV3('sk-test-eu'),
            privacy: { mode, redactionText: 'privacy-collector-redacted' },
          },
        } as AppConfig,
        user: { id: 'user-privacy' },
      });
    }

    it('exports metricsOnly through the real Collector', async () => {
      const prompt = process.env.SDK_PRIVACY_TEST_PROMPT;
      if (!prompt) throw new Error('Expected the synthetic prompt from the Collector test');
      const runId = 'privacy-collector';
      const config = await collectorConfig(runId, 'metricsOnly');
      expect(config.baseUrl).toBe(`${gateway}/tenant/eu`);
      await exportRun(runId, config, prompt);
    });

    it.each([true, false])('exports full mode with central export = %s', async (central) => {
      const runId = central ? 'privacy-central-allowed' : 'privacy-central-denied';
      const bytes = Buffer.from(`synthetic attachment for ${runId}`).toString('base64');
      const config = await collectorConfig(runId, 'full', central);
      await exportRun(runId, config, `${runId} data:text/plain;base64,${bytes}`);
      expect(ingress.requests).toEqual([]);
      expect(storage.requests).toEqual([]);
    });
  }
});
