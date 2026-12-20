import express from 'express';
import request from 'supertest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { SpanKind } from '@opentelemetry/api';
import { FileSources } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import {
  acceptAgentStartupTelemetry,
  agentStartupIngressMiddleware,
  agentStartupTelemetryMiddleware,
  getAgentStartupTelemetry,
} from '~/agents/startup';
import { initializeTelemetry, resetTelemetryForTests, shutdownTelemetry } from './sdk';
import { protectChatTelemetry } from '~/protection/telemetry';
import { executeWorkspaceTool } from '~/code/workspace';
import { observeToolExecution } from './tools';

const ENV = {
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/json',
  OTEL_NODE_RESOURCE_DETECTORS: 'none',
  OTEL_METRICS_EXPORTER: 'none',
};

interface Attribute {
  key: string;
  value: { stringValue?: string; intValue?: number; boolValue?: boolean };
}

interface WireSpan {
  name: string;
  kind: number;
  spanId: string;
  traceId: string;
  parentSpanId?: string;
  endTimeUnixNano: string;
  attributes: Attribute[];
}

interface WireLog {
  traceId?: string;
  body: { stringValue?: string };
  attributes: Attribute[];
}

interface TracePayload {
  resourceSpans?: { scopeSpans: { spans: WireSpan[] }[] }[];
}

interface LogPayload {
  resourceLogs?: { scopeLogs: { logRecords: WireLog[] }[] }[];
}

type Config = AppConfig | Error | undefined;
type ChatRequest = Request & { config?: AppConfig; user?: { id?: string; tenantId?: string } };

const ordinary: AppConfig = { config: {}, fileStrategy: FileSources.local, imageOutputType: 'png' };
const configs: Record<string, Config> = {
  ordinary,
  disconnected: ordinary,
  protected: { ...ordinary, filters: { messages: { pii: { action: 'audit' } } } },
  missing: undefined,
  failed: new Error('failed-config-error'),
};

function value(item: WireSpan | WireLog, key: string) {
  const found = item.attributes.find((attribute) => attribute.key === key)?.value;
  return found?.stringValue ?? found?.intValue ?? found?.boolValue;
}

/** Runs one tool the way a detached generation does: after the POST has been answered. */
async function generate(req: object, mode: string): Promise<void> {
  await observeToolExecution(
    { toolName: 'bash', toolCallId: `${mode}-call`, mode: 'foreground' },
    () =>
      executeWorkspaceTool({
        baseURL: 'https://code.example/v1',
        authHeaders: {},
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              protocolVersion: 1,
              operation: 'write_file',
              workspaceId: mode,
              path: 'notes.txt',
              bytesWritten: 5,
              created: true,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        request: {
          protocolVersion: 1,
          operation: 'write_file',
          workspaceId: mode,
          path: 'notes.txt',
          content: 'ready',
        },
      }),
  );
  getAgentStartupTelemetry(req)?.end('content_queued');
}

/** Real middleware, SDK, OTLP exporters and winston bridge against a local HTTP collector. */
describe('chat turn trace context', () => {
  const spans: WireSpan[] = [];
  const logs: WireLog[] = [];
  const turns: Promise<void>[] = [];
  const previous: NodeJS.ProcessEnv = {};
  let wire = '';

  const collector = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      wire += body;
      const payload: TracePayload & LogPayload = JSON.parse(body);
      for (const resource of payload.resourceSpans ?? []) {
        spans.push(...resource.scopeSpans.flatMap((scope) => scope.spans));
      }
      for (const resource of payload.resourceLogs ?? []) {
        logs.push(...resource.scopeLogs.flatMap((scope) => scope.logRecords));
      }
      res.setHeader('Content-Type', 'application/json');
      res.end('{}');
    });
  });

  beforeAll(async () => {
    collector.listen(0, '127.0.0.1');
    await once(collector, 'listening');
    const { port } = collector.address() as AddressInfo;
    const env = { ...ENV, OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}` };
    for (const [key, next] of Object.entries(env)) {
      previous[key] = process.env[key];
      process.env[key] = next;
    }
    initializeTelemetry({ OTEL_LOGS_ENABLED: 'true', OTEL_TRACING_ENABLED: 'true' });

    let loading!: () => void;
    const started = new Promise<void>((resolve) => {
      loading = resolve;
    });
    let continued!: () => void;
    const resumed = new Promise<void>((resolve) => {
      continued = resolve;
    });

    const run = (req: Request, res: Response) => {
      const { mode } = req.params;
      const answered = once(res, 'close');
      acceptAgentStartupTelemetry(req, `${mode}-stream`);
      turns.push(answered.then(() => generate(req, mode)));
      res.sendStatus(204);
    };
    const load = async (req: ChatRequest, res: Response, next: NextFunction) => {
      const { mode } = req.params;
      if (mode === 'disconnected') {
        const closed = once(res, 'close');
        loading();
        await closed;
      }
      await Promise.resolve();
      const config = configs[mode];
      if (config instanceof Error) {
        logger.error(config);
        return next(config);
      }
      req.config = config;
      next();
    };

    const app = express();
    app.use('/api/agents/chat', agentStartupIngressMiddleware);
    app.use((req: ChatRequest, _res, next) => {
      req.user = { id: 'owner', tenantId: 'tenant' };
      tenantStorage.run({ tenantId: 'tenant', userId: 'owner' }, next);
    });
    app.post(
      '/api/agents/chat/:mode',
      protectChatTelemetry(load, agentStartupTelemetryMiddleware),
      /** The chat router applies the gate again to a turn that submits text. */
      protectChatTelemetry((_req, _res, next) => next()),
      (req, res) => {
        if (res.destroyed) return continued();
        run(req, res);
      },
    );
    app.use((_error: Error, req: Request, res: Response, _next: NextFunction) => {
      req.params.mode = req.path.split('/').pop() ?? '';
      res.status(503);
      run(req, res);
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const abandoned = request(server).post('/api/agents/chat/disconnected');
      abandoned.end(() => undefined);
      await Promise.all([
        ...['ordinary', 'protected', 'missing', 'failed'].map((mode) =>
          request(server).post(`/api/agents/chat/${mode}`),
        ),
        started.then(() => {
          abandoned.abort();
        }),
        resumed,
      ]);
      await Promise.all(turns);
      await shutdownTelemetry();
    } finally {
      server.close();
    }
  });

  afterAll(async () => {
    await resetTelemetryForTests();
    collector.close();
    for (const [key, next] of Object.entries(previous)) {
      if (next === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = next;
      }
    }
  });

  it('keeps the startup span, the tool span and the tool logs of an ordinary turn in one trace', () => {
    const roots = spans.filter(
      (span) =>
        span.name === 'POST /api/agents/chat/:mode' && !value(span, 'librechat.request.aborted'),
    );
    expect(roots).toHaveLength(1);
    const [root] = roots;
    expect(root.kind).toBe(SpanKind.SERVER + 1);
    expect(root.parentSpanId ?? '').toBe('');
    expect(value(root, 'http.route')).toBe('/api/agents/chat/:mode');
    expect(value(root, 'enduser.id')).toBe('owner');
    expect(value(root, 'http.response.status_code')).toBe(204);

    const children = spans.filter((span) => span.parentSpanId === root.spanId);
    expect(children.map(({ name }) => name).sort()).toEqual([
      'librechat.agent.startup',
      'workspace.tool',
    ]);
    expect(children.every(({ traceId }) => traceId === root.traceId)).toBe(true);
    const tool = children.find(({ name }) => name === 'workspace.tool');
    expect(BigInt(tool?.endTimeUnixNano ?? 0)).toBeGreaterThan(BigInt(root.endTimeUnixNano));

    const records = logs.filter((log) => value(log, 'gen_ai.tool.call.id') === 'ordinary-call');
    expect(records.map((log) => value(log, 'event.name')).sort()).toEqual([
      'librechat.tool.execution.completed',
      'librechat.tool.execution.started',
    ]);
    expect(records.every(({ traceId }) => traceId === root.traceId)).toBe(true);
  });

  it('ends the span of a client that left while policy was loading', () => {
    const aborted = spans.filter((span) => value(span, 'librechat.request.aborted') === true);
    expect(aborted).toHaveLength(1);
    expect(value(aborted[0], 'http.response.status_code')).toBe(499);
  });

  it('exports nothing for protected, missing or failed policy', () => {
    expect(turns).toHaveLength(4);
    expect(spans).toHaveLength(4);
    expect(wire).toContain('ordinary-call');
    for (const mode of ['protected', 'missing', 'failed']) {
      expect(wire).not.toContain(`${mode}-`);
    }
    expect(spans.map((span) => value(span, 'workspace.id')).filter(Boolean)).toEqual(['ordinary']);
  });
});
