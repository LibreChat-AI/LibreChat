import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { FileSources } from 'librechat-data-provider';
import { Run, Providers, FakeChatModel } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import { buildLangfuseConfig } from './config';

const mediaHash = (marker: string) => createHash('sha256').update(marker).digest('base64');
const llmConfig = { provider: Providers.OPENAI, model: 'gpt-4o-mini', apiKey: 'fixture' };

async function execute(config: AppConfig, marker: string) {
  const run = await Run.create({
    runId: marker,
    graphConfig: { type: 'standard', llmConfig },
    langfuse: buildLangfuseConfig({ appConfig: config, runId: marker }),
  });
  if (!run.Graph) throw new Error('The fixture did not initialize its graph');
  run.Graph.overrideModel = new FakeChatModel({ responses: [`response-${marker}`] });
  await run.processStream(
    {
      messages: [
        new HumanMessage(
          `${marker} data:image/png;base64,${Buffer.from(marker).toString('base64')}`,
        ),
      ],
    },
    { configurable: { thread_id: marker, user_id: 'fixture-user' }, version: 'v2' },
  );
}

it('withholds protected SDK trace and media requests without blocking ordinary runs', async () => {
  const requests: Array<{ path: string; body: string }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = req.url ?? '';
    requests.push({ path, body: Buffer.concat(chunks).toString() });
    res.setHeader('content-type', 'application/json');
    res.end(path === '/api/public/media' ? '{"mediaId":"fixture","uploadUrl":null}' : '{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = process.env;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    process.env = {
      ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('LANGFUSE_'))),
      LANGFUSE_BASE_URL: `http://127.0.0.1:${address.port}`,
      LANGFUSE_PUBLIC_KEY: 'fixture-public',
      LANGFUSE_SECRET_KEY: 'fixture-secret',
      LANGFUSE_FLUSH_INTERVAL: '0.05',
      LANGFUSE_OTEL_COMPRESSION: 'none',
      TENANT_ISOLATION_STRICT: 'false',
    };
    const ordinary: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    };
    const audit: AppConfig = { ...ordinary, filters: { messages: { pii: { action: 'audit' } } } };
    await Promise.all([execute(audit, 'withheld-canary'), execute(ordinary, 'ordinary-canary')]);
    const deadline = Date.now() + 5_000;
    while (
      !requests.some(
        ({ path, body }) => path.endsWith('/traces') && body.includes('ordinary-canary'),
      ) ||
      !requests.some(({ path }) => path === '/api/public/media')
    ) {
      if (Date.now() >= deadline) throw new Error('Expected ordinary SDK trace and media requests');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const media = requests.filter(({ path }) => path === '/api/public/media');
    expect(media.some(({ body }) => body.includes(mediaHash('ordinary-canary')))).toBe(true);
    expect(media.some(({ body }) => body.includes(mediaHash('withheld-canary')))).toBe(false);
    expect(requests.every(({ body }) => !body.includes('withheld-canary'))).toBe(true);
  } finally {
    process.env = env;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});
