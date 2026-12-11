import { z } from 'zod';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { context } from '@opentelemetry/api';
import { FileSources } from 'librechat-data-provider';
import { isTracingSuppressed } from '@opentelemetry/core';
import type { AppConfig } from '@librechat/data-schemas';
import type { Server } from 'node:http';

process.env.CREDS_KEY =
  process.env.CREDS_KEY ?? '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

type Received = { path: string; method?: string; body: string };

/**
 * Every value a PII pattern covers, one per place a trace can carry text.
 * None may reach a Langfuse destination; the text around each must.
 */
const SECRET = {
  userKey: 'sk-live-UserKey0123456789abcd',
  user: 'EMP-100001',
  instructions: 'EMP-100002',
  assistant: 'EMP-100003',
  answer: 'ACCT-10000004',
  toolArgument: 'EMP-100005',
  toolArgumentKey: 'EMP-100006',
  toolResult: 'EMP-100007',
  toolError: 'EMP-100009',
  conversation: 'EMP-100010',
  label: 'EMP-100011',
  feedbackTag: 'EMP-100012',
  feedbackComment: 'EMP-100013',
} as const;

/** Text no pattern covers, in places the mask cannot read: replaced whole. */
const UNREAD = {
  oversized: 'unread-oversized-text',
  image: 'unread-image-bytes',
  email: 'casey@example.test',
  sender: 'unread-sender-name',
} as const;

/** Ordinary text beside the secrets, which a useful trace still shows. */
const READABLE = {
  user: 'what is the weather in Lisbon',
  assistant: 'checking the forecast service',
  answer: 'the forecast is sunny',
  toolResult: 'forecast-service-reply',
  comment: 'the answer was too short',
} as const;

const image = Buffer.from(UNREAD.image.repeat(8)).toString('base64');
const mediaHash = createHash('sha256').update(Buffer.from(image, 'base64')).digest('base64');
const custom = (id: string, regex: string) => ({ id, label: id, regex });

const protectedConfig = (langfuse: NonNullable<AppConfig['langfuse']> = {}): AppConfig => ({
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
  langfuse: {
    trace: {
      userIdField: 'email',
      userMetadataFields: ['email'],
      conversationMetadataFields: ['conversationId', 'modelLabel'],
    },
    ...langfuse,
    protectedTraces: { maxCharacters: 2_048, ...langfuse.protectedTraces },
  },
  filters: {
    messages: { pii: { action: 'audit', customPatterns: [custom('employee', 'EMP-\\d{6}')] } },
    toolArguments: {
      pii: {
        action: 'redact',
        starterPatterns: [],
        customPatterns: [custom('account', 'ACCT-\\d{8}')],
      },
    },
  },
});

async function listen(): Promise<{ url: string; requests: Received[]; server: Server }> {
  const requests: Received[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      path: req.url ?? '',
      method: req.method,
      body: Buffer.concat(chunks).toString(),
    });
    res.setHeader('content-type', 'application/json');
    res.end(req.url === '/api/public/media' ? '{"mediaId":"m","uploadUrl":null}' : '{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return { url: `http://127.0.0.1:${address.port}`, requests, server };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

const traces = (requests: Received[]): string =>
  requests
    .filter(({ path }) => path.endsWith('/traces'))
    .map(({ body }) => body)
    .join('\n');

/** Waits for `seen`, then for the exporter to go quiet, so a late span is not missed. */
async function settled(requests: Received[], seen: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  let count = -1;
  let quietSince = Date.now();
  while (!seen() || Date.now() - quietSince < 500) {
    if (Date.now() >= deadline) throw new Error('The expected trace was not exported');
    if (requests.length !== count) {
      count = requests.length;
      quietSince = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function leaks(text: string): string[] {
  return Object.entries({ ...SECRET, ...UNREAD })
    .filter(([, value]) => text.includes(value))
    .map(([name]) => name);
}

/**
 * A whole run through the real runtime, span processor and OTLP exporter: a
 * user message with an image, instructions, two model turns, a tool call with
 * arguments, a tool that fails, and trace metadata.
 */
async function chat(appConfig: AppConfig, runId: string, tenantId?: string): Promise<void> {
  const { Run, Providers } = await import('@librechat/agents');
  const { HumanMessage } = await import('@librechat/agents/langchain/messages');
  const { tool } = await import('@librechat/agents/langchain/tools');
  const { buildLangfuseConfig } = await import('./config');
  const lookup = tool(
    async ({ text }) =>
      text === 'long'
        ? `${UNREAD.oversized} `.repeat(200)
        : JSON.stringify({
            reply: JSON.stringify({ note: `${READABLE.toolResult} "${SECRET.toolResult}"` }),
          }),
    {
      name: 'lookup',
      description: 'Looks a value up.',
      schema: z.object({ text: z.string(), extra: z.record(z.string(), z.string()).optional() }),
    },
  );
  const fail = tool(
    async () => {
      throw new Error(`the lookup failed for ${SECRET.toolError}`);
    },
    { name: 'fail', description: 'Always fails.', schema: z.object({}) },
  );
  const run = await Run.create({
    runId,
    graphConfig: {
      type: 'standard',
      agents: [
        {
          agentId: 'agent',
          name: 'Agent',
          provider: Providers.OPENAI,
          clientOptions: { modelName: 'gpt-4o-mini', apiKey: 'fixture' },
          instructions: `answer briefly ${SECRET.instructions}`,
          maxContextTokens: 8_000,
          tools: [lookup, fail],
        },
      ],
    },
    langfuse: buildLangfuseConfig({
      appConfig,
      runId,
      tenantId,
      user: { id: 'user-internal', email: UNREAD.email },
      traceContext: {
        conversationId: `conversation ${SECRET.conversation}`,
        modelLabel: `label ${SECRET.label}`,
      },
    }),
    returnContent: true,
  });
  if (!run.Graph) throw new Error('The fixture did not initialize its graph');
  run.Graph.overrideTestModel(
    [`${READABLE.assistant} ${SECRET.assistant}`, `${READABLE.answer} ${SECRET.answer}`],
    1,
    [
      {
        id: 'call_lookup',
        name: 'lookup',
        type: 'tool_call',
        args: { text: SECRET.toolArgument, extra: { [SECRET.toolArgumentKey]: 'kept value' } },
      },
      { id: 'call_long', name: 'lookup', type: 'tool_call', args: { text: 'long' } },
      { id: 'call_fail', name: 'fail', type: 'tool_call', args: {} },
    ],
  );
  await run.processStream(
    {
      messages: [
        new HumanMessage(
          `${READABLE.user} ${SECRET.userKey} ${SECRET.user} data:image/png;base64,${image}`,
        ),
      ],
    },
    { configurable: { thread_id: runId, user_id: 'user-internal' }, version: 'v2' },
  );
}

/** As a chat request runs in production: host tracing suppressed, protected scope set. */
async function protectedChat(appConfig: AppConfig, runId: string, tenantId?: string) {
  const { runWithReplayProtection } = await import('~/protection/telemetry');
  let suppressed = false;
  await runWithReplayProtection(() => {
    suppressed = isTracingSuppressed(context.active());
    return chat(appConfig, runId, tenantId);
  });
  return suppressed;
}

describe('protected chat traces over the real exporter', () => {
  const env = process.env;
  const servers: Server[] = [];

  const withEnv = (values: Record<string, string>): void => {
    process.env = {
      ...Object.fromEntries(
        Object.entries(env).filter(
          ([key]) => !key.startsWith('LANGFUSE_') && !key.startsWith('OTEL_'),
        ),
      ),
      LANGFUSE_FLUSH_INTERVAL: '0.05',
      LANGFUSE_OTEL_COMPRESSION: 'none',
      ...values,
    };
  };

  afterEach(async () => {
    process.env = env;
    await Promise.all(servers.splice(0).map(close));
  });

  it('exports the trace and its feedback with every pattern match replaced', async () => {
    const central = await listen();
    servers.push(central.server);
    withEnv({
      LANGFUSE_BASE_URL: central.url,
      LANGFUSE_PROJECT_ID: 'central-project',
      LANGFUSE_PUBLIC_KEY: 'central-public',
      LANGFUSE_SECRET_KEY: 'central-secret',
      TENANT_ISOLATION_STRICT: 'false',
    });
    const appConfig = protectedConfig();
    // The same deployment without PII protection exports all of it, so each position is real.
    // That run also installs the runtime's context manager: the next one is really suppressed.
    const ordinary: AppConfig = { ...appConfig, filters: undefined };
    await chat(ordinary, 'ordinary-run');
    await settled(central.requests, () => traces(central.requests).includes(SECRET.answer));
    expect(leaks(traces(central.requests))).toEqual(
      expect.arrayContaining([
        'userKey',
        'user',
        'assistant',
        'answer',
        'toolArgument',
        'toolArgumentKey',
        'toolResult',
        'toolError',
        'conversation',
        'label',
        'oversized',
        'email',
      ]),
    );
    central.requests.length = 0;

    await expect(protectedChat(appConfig, 'protected-run')).resolves.toBe(true);
    await settled(central.requests, () => {
      const sent = traces(central.requests);
      return sent.includes(READABLE.answer) && sent.includes(READABLE.user);
    });

    const { sendFeedbackScore } = await import('./feedback');
    const { traceIdForMessage } = await import('./trace');
    await runWithScope(() =>
      sendFeedbackScore({
        appConfig,
        traceId: traceIdForMessage('protected-run'),
        sampled: true,
        feedback: {
          rating: 'thumbsDown',
          tag: `tag ${SECRET.feedbackTag}`,
          text: `${READABLE.comment} ${SECRET.feedbackComment}`,
        },
        metadata: { sender: UNREAD.sender, messageId: 'message-1' },
      }),
    );

    const sent = traces(central.requests);
    const everything = central.requests.map(({ body }) => body).join('\n');
    expect(leaks(everything)).toEqual([]);
    for (const text of [READABLE.user, READABLE.assistant, READABLE.answer, READABLE.toolResult]) {
      expect(sent).toContain(text);
    }
    expect(sent).toContain(`${READABLE.user} [CREDENTIAL] [CUSTOM]`);
    expect(sent).toContain(`${READABLE.answer} [CUSTOM]`);
    expect(sent).toContain('kept value');
    expect(sent).toContain('conversation [CUSTOM]');
    expect(sent).toContain('user-internal');

    const media = central.requests.filter(({ path }) => path === '/api/public/media');
    expect(media.some(({ body }) => body.includes(mediaHash))).toBe(false);

    const scores = central.requests.filter(({ path }) => path === '/api/public/scores');
    expect(scores).toHaveLength(1);
    expect(JSON.parse(scores[0].body)).toMatchObject({
      traceId: traceIdForMessage('protected-run'),
      value: 0,
      comment: `tag [CUSTOM]: ${READABLE.comment} [CUSTOM]`,
      metadata: { tag: 'tag [CUSTOM]', messageId: 'message-1' },
    });
    expect(JSON.parse(scores[0].body).metadata).not.toHaveProperty('sender');
  });

  it('sends nothing when the deployment turns protected traces off', async () => {
    const central = await listen();
    servers.push(central.server);
    withEnv({
      LANGFUSE_BASE_URL: central.url,
      LANGFUSE_PROJECT_ID: 'central-project',
      LANGFUSE_PUBLIC_KEY: 'central-public',
      LANGFUSE_SECRET_KEY: 'central-secret',
      TENANT_ISOLATION_STRICT: 'false',
    });
    const appConfig = protectedConfig({ protectedTraces: { mode: 'off' } });

    await expect(protectedChat(appConfig, 'off-run')).resolves.toBe(true);
    const { sendFeedbackScore } = await import('./feedback');
    const { traceIdForMessage } = await import('./trace');
    await sendFeedbackScore({
      appConfig,
      traceId: traceIdForMessage('off-run'),
      sampled: true,
      feedback: { rating: 'thumbsUp', text: READABLE.comment },
    });
    await new Promise((resolve) => setTimeout(resolve, 750));

    expect(central.requests).toEqual([]);
  });

  it('keeps a tenant-only trace out of the central project', async () => {
    const collector = await listen();
    const central = await listen();
    servers.push(collector.server, central.server);
    withEnv({
      LANGFUSE_BASE_URL: central.url,
      LANGFUSE_PROJECT_ID: 'central-project',
      LANGFUSE_PUBLIC_KEY: 'central-public',
      LANGFUSE_SECRET_KEY: 'central-secret',
      LANGFUSE_FANOUT_ENABLED: 'true',
      LANGFUSE_FANOUT_COLLECTOR_URL: collector.url,
      TENANT_ISOLATION_STRICT: 'true',
    });
    const { encryptV3 } = await import('@librechat/data-schemas');
    const connection = {
      enabled: true,
      publicKey: 'tenant-public',
      secretKey: encryptV3('tenant-secret'),
      destination: 'us',
    } as NonNullable<AppConfig['langfuse']>;
    const tenantOnly = protectedConfig({ ...connection, protectedTraces: { mode: 'tenant' } });

    await expect(protectedChat(tenantOnly, 'tenant-run', 'tenant-1')).resolves.toBe(true);
    await settled(collector.requests, () => traces(collector.requests).includes(READABLE.answer));
    // A tenant without its own project has nowhere a tenant-only trace may go.
    await protectedChat(
      protectedConfig({ protectedTraces: { mode: 'tenant' } }),
      'tenant-less-run',
      'tenant-2',
    );
    await new Promise((resolve) => setTimeout(resolve, 750));

    const sent = collector.requests.filter(({ path }) => path.endsWith('/traces'));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(({ path }) => path.startsWith('/tenant/us/'))).toBe(true);
    const bodies = sent.map(({ body }) => body).join('\n');
    expect(leaks(bodies)).toEqual([]);
    expect(bodies).toContain(`${READABLE.answer} [CUSTOM]`);
    expect(bodies).toContain('librechat.langfuse.central_export.enabled');
    expect(bodies).not.toContain('tenant-2');
    expect(central.requests).toEqual([]);

    const { getScoreDestinations } = await import('./destinations');
    const { traceIdForMessage } = await import('./trace');
    const destinations = await getScoreDestinations(
      tenantOnly,
      traceIdForMessage('tenant-run'),
      true,
    );
    expect(destinations.map(({ name }) => name)).toEqual(['tenant']);
  });
});

async function runWithScope<T>(run: () => Promise<T>): Promise<T> {
  const { runWithReplayProtection } = await import('~/protection/telemetry');
  return runWithReplayProtection(run);
}
