import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

const mediaHash = (marker: string) => createHash('sha256').update(marker).digest('base64');

it('withholds protected media and unmasked text while ordinary uploads recover from transient failures', async () => {
  const requests: Array<{ path: string; method?: string; body: string }> = [];
  const marker = 'ordinary-canary';
  const hash = mediaHash(marker);
  const mediaId = hash.replaceAll('+', '-').replaceAll('/', '_').slice(0, 22);
  const mediaPath = '/api/public/media';
  const uploadPath = '/fixture-upload';
  const statusPath = `${mediaPath}/${mediaId}`;
  let url: string;
  let issued = false;
  let uploads = 0;
  let updates = 0;
  let reported = false;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = req.url ?? '';
    const body = Buffer.concat(chunks).toString();
    requests.push({ path, method: req.method, body });
    res.setHeader('content-type', 'application/json');
    if (path === mediaPath && req.method === 'POST') {
      const issue = !issued && body.includes(hash);
      if (issue) issued = true;
      const uploadUrl = issue ? `${url}${uploadPath}` : null;
      res.end(JSON.stringify({ mediaId, uploadUrl }));
      return;
    }
    if (path === uploadPath && req.method === 'PUT') {
      res.statusCode = ++uploads === 1 ? 503 : 200;
      res.end();
      return;
    }
    if (path === statusPath && req.method === 'PATCH') {
      res.statusCode = ++updates === 1 ? 503 : 204;
      reported ||= res.statusCode === 204 && body.includes('"uploadHttpStatus":200');
      res.end();
      return;
    }
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = process.env;
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    url = `http://127.0.0.1:${address.port}`;
    process.env = {
      ...Object.fromEntries(
        Object.entries(env).filter(
          ([key]) => !key.startsWith('LANGFUSE_') && !key.startsWith('OTEL_'),
        ),
      ),
      LANGFUSE_BASE_URL: url,
      LANGFUSE_PROJECT_ID: 'fixture-project',
      LANGFUSE_PUBLIC_KEY: 'fixture-public',
      LANGFUSE_SECRET_KEY: 'fixture-secret',
      LANGFUSE_FLUSH_INTERVAL: '0.05',
      LANGFUSE_OTEL_COMPRESSION: 'none',
      TENANT_ISOLATION_STRICT: 'false',
    };
    const { Run, Providers, FakeChatModel } = await import('@librechat/agents');
    const { HumanMessage } = await import('@librechat/agents/langchain/messages');
    const { buildLangfuseConfig } = await import('./config');
    const llmConfig = { provider: Providers.OPENAI, model: 'gpt-4o-mini', apiKey: 'fixture' };
    const execute = async (config: AppConfig, marker: string) => {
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
              `${marker} sk-${marker} data:image/png;base64,${Buffer.from(marker).toString('base64')}`,
            ),
          ],
        },
        { configurable: { thread_id: marker, user_id: 'fixture-user' }, version: 'v2' },
      );
    };
    const ordinary: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
    };
    const audit: AppConfig = { ...ordinary, filters: { messages: { pii: { action: 'audit' } } } };
    await Promise.all([execute(audit, 'withheld-canary'), execute(ordinary, marker)]);
    const deadline = Date.now() + 10_000;
    const traced = (text: string) =>
      requests.some(({ path, body }) => path.endsWith('/traces') && body.includes(text));
    while (!traced(`sk-${marker}`) || !traced('withheld-canary [CREDENTIAL]') || !reported) {
      if (Date.now() >= deadline)
        throw new Error('Expected both SDK traces and successful media status');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const media = requests.filter(({ path }) => path === mediaPath);
    expect(media.some(({ body }) => body.includes(hash))).toBe(true);
    expect(media.some(({ body }) => body.includes(mediaHash('withheld-canary')))).toBe(false);
    expect(uploads).toBe(2);
    expect(updates).toBe(2);
    expect(requests.filter(({ path }) => path === uploadPath)).toEqual(
      expect.arrayContaining([{ path: uploadPath, method: 'PUT', body: marker }]),
    );
    // The protected chat is traced with the pattern match replaced, and its image is never offered.
    expect(requests.every(({ body }) => !body.includes('sk-withheld-canary'))).toBe(true);
  } finally {
    process.env = env;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
});
