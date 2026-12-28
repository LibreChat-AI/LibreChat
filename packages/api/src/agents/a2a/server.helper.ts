import express from 'express';
import { createServer } from 'node:http';
import { TaskState, Role } from '@a2a-js/sdk';
import { DefaultRequestHandler, InMemoryTaskStore, AgentEvent } from '@a2a-js/sdk/server';
import {
  UserBuilder,
  restHandler,
  jsonRpcHandler,
  agentCardHandler,
} from '@a2a-js/sdk/server/express';
import type { AgentExecutor, ExecutionEventBus, RequestContext } from '@a2a-js/sdk/server';
import type { AgentCard, Message, Part, StreamResponse } from '@a2a-js/sdk';
import type { AddressInfo, Socket } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, unknown>;
  body: string;
  /** The JSON-RPC method, or the path of an HTTP+JSON call. */
  call: string;
}

export const text = (value: string): Part => ({
  content: { $case: 'text', value },
  metadata: undefined,
  mediaType: 'text/plain',
  filename: '',
});

/** A part as Google ADK writes a tool call and its result. */
export const mark = (type: string, value: object): Part => ({
  content: { $case: 'data', value },
  metadata: { type },
  mediaType: '',
  filename: '',
});

/** What a test writes its agent with: one call per event, on the task being executed. */
export class Script {
  constructor(
    readonly context: RequestContext,
    private readonly bus: ExecutionEventBus,
  ) {}

  /** A server has to publish the task first, on every execution. */
  begin(): void {
    const { taskId, contextId, userMessage, task } = this.context;
    const status = { state: TaskState.TASK_STATE_WORKING, message: undefined, timestamp: '' };
    const fresh = { id: taskId, contextId, artifacts: [], history: [userMessage] };
    this.bus.publish(AgentEvent.task({ metadata: undefined, ...(task ?? fresh), status }));
  }

  status(state: TaskState, words?: string): void {
    const { taskId, contextId } = this.context;
    const message: Message | undefined =
      words == null
        ? undefined
        : {
            taskId,
            contextId,
            messageId: `m-${Math.random()}`,
            role: Role.ROLE_AGENT,
            parts: [text(words)],
            metadata: undefined,
            extensions: [],
            referenceTaskIds: [],
          };
    const status = { state, message, timestamp: new Date().toISOString() };
    this.bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status, metadata: undefined }));
  }

  artifact(
    parts: Part[] | string,
    { id = 'answer', name = '', append = false, last = false } = {},
  ) {
    const { taskId, contextId } = this.context;
    this.bus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        append,
        lastChunk: last,
        metadata: undefined,
        artifact: {
          name,
          artifactId: id,
          description: '',
          parts: typeof parts === 'string' ? [text(parts)] : parts,
          metadata: undefined,
          extensions: [],
        },
      }),
    );
  }

  /** Sends a recorded event, as if it were about the task being executed. */
  send({ payload }: StreamResponse): void {
    const { taskId, contextId } = this.context;
    if (payload?.$case === 'statusUpdate')
      this.bus.publish(AgentEvent.statusUpdate({ ...payload.value, taskId, contextId }));
    if (payload?.$case === 'artifactUpdate')
      this.bus.publish(AgentEvent.artifactUpdate({ ...payload.value, taskId, contextId }));
  }

  get said(): string {
    return this.context.userMessage.parts
      .map(({ content }) => (content?.$case === 'text' ? content.value : ''))
      .join('|');
  }
}

export interface A2AServer {
  origin: string;
  /** `host:port`, as an operator would allow it. */
  address: string;
  card: string;
  requests: RecordedRequest[];
  canceled: string[];
  /** The calls made, without the reading of the card. */
  calls(): string[];
  /** What a stream over HTTP+JSON says instead, exactly as given. */
  stream?: string;
  /** Breaks every open connection, as a proxy or a restart does. */
  cut(): void;
  /** Optional custom handler for `GET /files/:name`. */
  fileHandler?: express.RequestHandler;
  close(): Promise<void>;
}

/** A real A2A server on a local port, whose agent is the given function. */
export async function startA2AServer(
  execute: (script: Script) => Promise<void> | void,
  overrides: (origin: string) => Partial<AgentCard> = () => ({}),
  fixedPort = 0,
  sign: (card: AgentCard) => Promise<AgentCard> = async (card) => card,
): Promise<A2AServer> {
  const app = express();
  const server = createServer(app);
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => {
    server.listen(fixedPort, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  const requests: RecordedRequest[] = [];
  const canceled: string[] = [];
  const card = await sign({
    name: 'Travel',
    description: 'Books trains',
    version: '1',
    provider: undefined,
    supportedInterfaces: [
      { url: `${origin}/rpc`, protocolBinding: 'JSONRPC', tenant: '', protocolVersion: '1.0' },
      { url: `${origin}/rest`, protocolBinding: 'HTTP+JSON', tenant: '', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: true, extensions: [] },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [],
    signatures: [],
    ...overrides(origin),
  });
  const executor: AgentExecutor = {
    async execute(context, bus) {
      const script = new Script(context, bus);
      script.begin();
      await execute(script);
      bus.finished();
    },
    async cancelTask(taskId, bus) {
      canceled.push(taskId);
      const status = { state: TaskState.TASK_STATE_CANCELED, message: undefined, timestamp: '' };
      const contextId = '';
      bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status, metadata: undefined }));
      bus.finished();
    },
  };
  const requestHandler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
  const userBuilder = UserBuilder.noAuthentication;
  app.use(express.json({ limit: '50mb', type: () => true }));
  app.use((req, _res, next) => {
    const body = req.body == null ? '' : JSON.stringify(req.body);
    const call = req.body?.method ?? req.path;
    requests.push({ method: req.method, path: req.path, headers: req.headers, body, call });
    next();
  });
  app.post(/^\/rest\/message:stream$/, (_req, res, next) => {
    if (running.stream == null) next();
    else res.type('text/event-stream').send(running.stream);
  });
  app.use('/card.json', agentCardHandler({ agentCardProvider: requestHandler }));
  app.use('/rpc', jsonRpcHandler({ requestHandler, userBuilder }));
  app.use('/rest', restHandler({ requestHandler, userBuilder }));
  app.get('/files/:name', (req, res, next) => {
    if (running.fileHandler) {
      running.fileHandler(req, res, next);
      return;
    }
    res.type('text/csv').send(`file ${req.params.name}`);
  });
  app.get('/moved', (req, res) => res.redirect(String(req.query.to)));
  const running: A2AServer = {
    origin,
    requests,
    canceled,
    card: `${origin}/card.json`,
    address: `127.0.0.1:${port}`,
    calls: () => requests.map(({ call }) => call).filter((call) => call !== '/card.json'),
    cut: () => sockets.forEach((socket) => socket.destroy()),
    close: () =>
      new Promise((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
  return running;
}
