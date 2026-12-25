const { execFile } = require('node:child_process');
const { createServer } = require('node:http');
const { promisify } = require('node:util');

/** OTLP span kinds. */
const SERVER = 2;
const CLIENT = 3;

it('exports ordinary startup spans but no protected POST or GET replay spans', async () => {
  const payloads = [];
  const collector = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      payloads.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
  });
  await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
  try {
    await promisify(execFile)(
      process.execPath,
      [
        '-e',
        `
      const { initializeTelemetry, protectChatTelemetry, protectChatReplayTelemetry } = require('@librechat/api/telemetry');
      const sdk = initializeTelemetry();
      const express = require('express');
      const { trace } = require('@opentelemetry/api');
      const { agentStartupIngressMiddleware, agentStartupTelemetryMiddleware, acceptAgentStartupTelemetry, getAgentStartupTelemetry } = require('@librechat/api');
      const app = express();
      app.use('/api/agents/chat', agentStartupIngressMiddleware);
      const policy = protectChatTelemetry(async (req, _res, next) => {
        await Promise.resolve();
        if (req.params.mode === 'missing') return next(new Error('Missing fixture config'));
        req.config = req.params.mode === 'protected' ? { filters: { messages: { pii: { action: 'audit' } } } } : {};
        next();
      }, agentStartupTelemetryMiddleware);
      app.post('/api/agents/chat/:mode', policy, (req, res) => {
        acceptAgentStartupTelemetry(req, req.params.mode + '-startup-canary');
        trace.getTracer('fixture').startSpan(req.params.mode + '-post-canary').end();
        getAgentStartupTelemetry(req)?.end('content_queued');
        res.sendStatus(204);
      });
      app.get('/api/agents/chat/stream/:id', protectChatReplayTelemetry, (_req, res) => {
        trace.getTracer('fixture').startSpan('replay-get-canary').end();
        res.sendStatus(204);
      });
      app.use((_error, _req, res, _next) => res.sendStatus(503));
      const server = app.listen(0, '127.0.0.1', async () => {
        try {
          const base = 'http://127.0.0.1:' + server.address().port + '/api/agents/chat/';
          const statuses = await Promise.all(['protected', 'missing', 'ordinary', 'stream/replay'].map(async (path) => {
            const reply = await fetch(base + path, { method: path.startsWith('stream/') ? 'GET' : 'POST' });
            return reply.status;
          }));
          require('node:assert/strict').deepEqual(statuses, [204, 503, 204, 204]);
        } catch (error) { console.error(error); process.exitCode = 1; }
        finally { server.close(); await sdk.shutdown(); }
      });
    `,
      ],
      {
        timeout: 20_000,
        env: {
          ...process.env,
          OTEL_SDK_DISABLED: 'false',
          OTEL_TRACING_ENABLED: 'true',
          OTEL_LOGS_ENABLED: 'false',
          OTEL_TRACES_EXPORTER: 'otlp',
          OTEL_METRICS_EXPORTER: 'none',
          OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
          OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'http/json',
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${collector.address().port}/v1/traces`,
          OTEL_NODE_RESOURCE_DETECTORS: 'none',
        },
      },
    );
    const wire = payloads.join('\n');
    expect(wire).toContain('ordinary-post-canary');
    expect(wire).toContain('librechat.agent.startup');
    expect(wire).not.toContain('protected-post-canary');
    expect(wire).not.toContain('protected-startup-canary');
    expect(wire).not.toContain('replay-get-canary');

    const spans = payloads.flatMap((payload) =>
      JSON.parse(payload).resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans),
      ),
    );
    const inbound = spans.filter((span) => span.kind === SERVER);
    expect(inbound.map((span) => span.name)).toEqual(['POST /api/agents/chat/:mode']);
    const [{ traceId, parentSpanId, startTimeUnixNano }] = inbound;
    expect(spans.find((span) => span.spanId === parentSpanId)).toMatchObject({
      kind: CLIENT,
      traceId,
    });
    for (const name of ['librechat.agent.startup', 'ordinary-post-canary']) {
      const child = spans.find((span) => span.name === name);
      expect(child.traceId).toBe(traceId);
      /** The inbound span opens late, so it has to be backdated to when the request arrived. */
      expect(BigInt(child.startTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(startTimeUnixNano));
    }
  } finally {
    await new Promise((resolve) => collector.close(resolve));
  }
}, 25_000);
