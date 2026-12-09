import { preview } from 'vite';

const id = 'fixture-chat';
const generation = { streamId: id, generationCreatedAt: 3000, generationProtocolVersion: 2 };
const api = '/deployment/api';
const base = `${api}/agents/chat`;
let active = false;
let resumed;
let statusRead = false;
let streamed = false;

const send = (res, frame) => res.write(`data: ${JSON.stringify(frame)}\n\n`);
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}
async function body(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return JSON.parse(data);
}

async function handle(req, res, next) {
  const url = new URL(req.url, 'http://localhost');
  if (
    req.method === 'GET' &&
    (url.pathname === `${api}/config` || url.pathname === '/deployment/inline/api/config')
  ) {
    if (
      req.headers.authorization !== 'Bearer fixture-token' ||
      req.headers['x-tenant'] !== 'fixture-tenant'
    )
      return json(res, 401, {});
    const theme =
      url.pathname === `${api}/config`
        ? 'clickhouse'
        : {
            version: 1,
            name: 'inline',
            modes: { light: { colors: { 'rgb-surface-primary': '24 35 46' } } },
          };
    return json(res, 200, { interface: { theme } });
  }
  if (!url.pathname.startsWith(`${api}/`)) return next();
  if (
    req.headers.authorization !== 'Bearer fixture-token' ||
    req.headers['x-tenant'] !== 'fixture-tenant'
  )
    return json(res, 401, {});
  if (req.headers['x-librechat-generation-protocol'] !== '2') return json(res, 400, {});
  if (req.method === 'POST' && req.headers['content-type'] !== 'application/json')
    return json(res, 415, {});
  if (req.method === 'GET' && url.pathname === `${api}/convos`) {
    return json(res, 200, { conversations: [{ conversationId: id }], nextCursor: null });
  }
  if (
    req.method === 'GET' &&
    url.pathname === `${api}/agents` &&
    url.searchParams.get('requiredPermission') === '1'
  ) {
    return json(res, 200, { data: [{ id: 'fixture-agent' }], has_more: false });
  }
  if (req.method === 'GET' && url.pathname === `${api}/messages/${id}`) {
    return json(res, 200, [{ messageId: 'prior-message', text: 'Prior reply' }]);
  }
  if (
    req.method === 'GET' &&
    url.pathname === `${api}/models` &&
    url.searchParams.get('endpoint') === 'agents'
  ) {
    return json(res, 200, { agents: ['fixture-model'] });
  }
  if (req.method === 'POST' && url.pathname === `${base}/agents`) {
    const payload = await body(req);
    if (payload.text !== 'Hello' || payload.conversationId !== id || 'context' in payload) {
      return json(res, 400, {});
    }
    active = true;
    statusRead = false;
    streamed = false;
    resumed = undefined;
    return json(res, 200, { ...generation, conversationId: id });
  }
  if (req.method === 'GET' && url.pathname === `${base}/status/${id}`) {
    statusRead = streamed;
    return json(res, 200, { ...generation, active, createdAt: generation.generationCreatedAt });
  }
  if (req.method === 'POST' && url.pathname === `${base}/abort`) {
    const payload = await body(req);
    if (!resumed || !active || payload.streamId !== id || payload.generationCreatedAt !== 3000) {
      return json(res, 400, {});
    }
    active = false;
    send(resumed, {
      final: true,
      terminalStatus: 'aborted',
      responseMessage: {
        messageId: 'fixture-reply',
        conversationId: id,
        isCreatedByUser: false,
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: 'lookup-1',
              name: 'lookup_records',
              args: '{}',
              output: 'Found 3 records',
              runStepStatus: 'completed',
            },
          },
          { type: 'text', text: '**Backend reply**' },
        ],
      },
    });
    resumed.end();
    return json(res, 200, { success: true });
  }
  if (
    req.method !== 'GET' ||
    url.pathname !== `${base}/stream/${id}` ||
    !active ||
    url.searchParams.get('generationCreatedAt') !== '3000'
  ) {
    return json(res, 400, {});
  }
  const replay = url.searchParams.get('resume') === 'true';
  if (replay && !statusRead) return json(res, 409, {});
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  if (replay) {
    resumed = res;
    return send(res, { sync: true, conversationId: id });
  }
  streamed = true;
  return send(res, { message: true, text: 'Hello' });
}

await preview({
  configFile: false,
  preview: { host: '127.0.0.1', port: 4178, strictPort: true },
  plugins: [
    {
      name: 'fixture-generation',
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          void handle(req, res, next).catch(next);
        });
      },
    },
  ],
});
