import { createHash, randomUUID } from 'node:crypto';
import { A2A_TASK_PREFIX } from '@librechat/data-schemas';
import { TaskNotCancelableError } from '@a2a-js/sdk/errors';
import { PermissionBits, hasPermissions } from 'librechat-data-provider';
import {
  Task,
  AgentCard,
  TaskState,
  StreamResponse,
  ListTasksResponse,
  A2A_VERSION_HEADER,
} from '@a2a-js/sdk';
import type {
  AppConfig,
  ResponseTasks,
  ResponseTaskOwner,
  StoredResponseRecord,
} from '@librechat/data-schemas';
import type { A2AServingConfig, Agent } from 'librechat-data-provider';
import type { NextFunction, Response, RequestHandler } from 'express';
import type { createBackgroundResponseService } from '~/agents/responses/background';
import type { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import type { ResponseDecisionSubmission } from '~/agents/responses/decision';
import type { GetRemoteAgentPermissionsDeps } from '~/apiKeys/service';
import type { ResponseRequest } from '~/agents/responses/types';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { ListCall, SendCall, Call } from './request';
import type { RemoteTextRedaction } from '~/protection';
import type { TaskJob, TaskReader } from './stream';
import type { TaskDetails } from './task';
import type { ServedAgent } from './card';
import {
  notFound,
  malformed,
  unavailable,
  unsupported,
  encodeError,
  ServingError,
  encodeRefusal,
  insufficientBalance,
} from './errors';
import {
  toTask,
  isEnded,
  readTaskText,
  MESSAGE_ID_KEY,
  storedStatuses,
  readPendingAction,
} from './task';
import { followTask, diffTask, isAnswerable, StreamSlots } from './stream';
import { getRemoteAgentPermissions } from '~/apiKeys/service';
import { readCall, readRpcId, writeCursor } from './request';
import { responseTenantId } from '~/agents/responses/scope';
import { createAgentRunEnvelope } from '~/agents/envelope';
import { startSseKeepalive } from '~/stream/keepalive';
import { setupStreamingResponse } from '~/agents/sse';
import { isAgentOffered } from '~/modelSpecs/locks';
import { getServingConfig } from './config';
import { buildServedCard } from './card';

type AgentRecord = ServedAgent & Pick<Agent, 'sdk_runtime'> & { _id: { toString: () => string } };

type AccessQuery = Omit<
  Parameters<GetRemoteAgentPermissionsDeps['getEffectivePermissions']>[0],
  'resourceId'
> & { resourceId: string };

export interface A2AServerDeps {
  /** The settings of the operator, without those of a role or a person. */
  getBaseConfig: () => Promise<AppConfig>;
  /** The public address of this server, never taken from a request. */
  origin?: string;
  /** The address of the web app, for links to a chat. */
  appOrigin?: string;
  getAgent: (query: { id: string }) => Promise<AgentRecord | null>;
  /** Replaces private details in what the caller says, before anything reads or stores it. */
  redact: RemoteTextRedaction['message'];
  getEffectivePermissions: (query: AccessQuery) => Promise<number>;
  tasks: ResponseTasks;
  /** Background responses, which every task is. */
  responses: {
    isReady: () => boolean;
    /** Without a request, each call reads the owner of the task again. */
    service: (req?: ApiKeyAuthRequest) => ReturnType<typeof createBackgroundResponseService>;
    submit: ResponseDecisionSubmission;
  };
  jobs: Pick<GenerationJobManagerClass, 'getJobStore' | 'updateMetadata'>;
  onError: (error: unknown) => void;
}

/** What is known of a request, from the check that let it in to its answer. */
interface Exchange {
  config: A2AServingConfig;
  agent?: AgentRecord;
  id: string | number | null;
  call?: Call;
  record?: StoredResponseRecord;
  /** The answer to a question that waits, not given yet. */
  answer?: { actionId: string; answer?: string; answers?: Record<string, string> };
  /** The messages that have answered earlier questions of the task. */
  answered?: string[];
}

export type A2AHandler = (
  req: ApiKeyAuthRequest,
  res: Response,
  next: NextFunction,
) => void | Promise<void>;

export interface A2AServer {
  /** 404 for everybody while A2A is off, before anything of the request is read. */
  gate: A2AHandler;
  /** Wraps the sign-in with a key, so that every failure of it reads the same. */
  signIn: (authenticate: RequestHandler) => A2AHandler;
  /** Lets through only an agent that the key may use, and says 404 of every other. */
  access: A2AHandler;
  card: A2AHandler;
  /** Reads the call. Answers it, or passes on one that starts or continues a run. */
  read: A2AHandler;
  /** Starts or continues the run. Goes behind the checks that every run goes through. */
  start: A2AHandler;
  /** Answers a call that has started or continued a run. */
  reply: A2AHandler;
  /** Whatever else is asked for at this address. */
  missing: A2AHandler;
  fail: (error: unknown, req: ApiKeyAuthRequest, res: Response, next: NextFunction) => void;
}

const readOrigin = (value: string | undefined): string =>
  (value || 'http://localhost:3080').replace(/\/+$/, '');

const sha256 = (...parts: string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/** The task waits for its owner, who decides in the browser. */
const isWaiting = (task: Task): boolean =>
  task.status?.state === TaskState.TASK_STATE_AUTH_REQUIRED;

/** Hands a failure on to the handler for it. */
const caught =
  (work: A2AHandler): A2AHandler =>
  async (req, res, next) => {
    try {
      await work(req, res, next);
    } catch (error) {
      next(error);
    }
  };

function refuseAnswer({ status }: { status: number }): Error {
  if (status === 404) return notFound();
  if (status === 409) return unsupported('The task is not waiting for this answer any more.');
  if (status === 429) return insufficientBalance();
  if (status === 503) return unavailable();
  return malformed('This answer was not accepted.');
}

function sendMissing(res: Response): void {
  res.status(404).json({ error: { message: 'Not found.', code: 'not_found' } });
}

/**
 * Serves saved agents over A2A (JSON-RPC, protocol version 1). It translates: a message becomes a
 * background response, and a task is read from it. It runs nothing itself and keeps nothing.
 */
export function createA2AServer(deps: A2AServerDeps): A2AServer {
  const exchanges = new WeakMap<object, Exchange>();
  const slots = new StreamSlots();
  const origin = readOrigin(deps.origin);
  const appOrigin = readOrigin(deps.appOrigin);

  function exchangeOf(req: ApiKeyAuthRequest): Exchange {
    const exchange = exchanges.get(req);
    if (!exchange) throw new Error('A2A request was not admitted');
    return exchange;
  }

  function ownerOf(req: ApiKeyAuthRequest): ResponseTaskOwner {
    const { user, apiKeyId } = req;
    const agentId = exchangeOf(req).agent?.id;
    if (!user?.id || !apiKeyId || !agentId) throw new Error('A2A request has no owner');
    return {
      userId: user.id,
      tenantId: responseTenantId(user.tenantId),
      sourceKeyId: apiKeyId,
      agentId,
    };
  }

  function sendResult(req: ApiKeyAuthRequest, res: Response, result: unknown): void {
    res.status(200).json({ jsonrpc: '2.0', id: exchangeOf(req).id, result });
  }

  function sendError(req: ApiKeyAuthRequest, res: Response, error: unknown): void {
    const encoded = encodeError(error);
    if (encoded.code === encodeError(undefined).code) deps.onError(error);
    const body = { jsonrpc: '2.0', id: exchangeOf(req).id, error: encoded };
    if (!res.headersSent) res.status(200).json(body);
    else if (!res.writableEnded) res.end(`data: ${JSON.stringify(body)}\n\n`);
  }

  /** Answers with the error, whatever `work` failed with. */
  const guarded =
    (work: A2AHandler): A2AHandler =>
    async (req, res, next) => {
      try {
        await work(req, res, next);
      } catch (error) {
        sendError(req, res, error);
      }
    };

  /** Reads the job of a task, only when it is that task's own. */
  async function readJob(
    owner: ResponseTaskOwner,
    record: StoredResponseRecord,
  ): Promise<TaskJob | undefined> {
    const job = await deps.jobs.getJobStore().getJob(record.responseId);
    const own =
      job != null &&
      job.createdAt === record.generationCreatedAt &&
      job.userId === owner.userId &&
      responseTenantId(job.tenantId) === owner.tenantId;
    return own ? job : undefined;
  }

  /** The ids of the tasks that wait for an answer or a decision which can be given now. */
  async function findAnswerable(
    owner: ResponseTaskOwner,
    records: readonly StoredResponseRecord[],
  ): Promise<Set<string>> {
    const paused = records.filter(({ status }) => status === 'requires_action');
    const jobs = await Promise.all(paused.map((record) => readJob(owner, record)));
    const answerable = paused.filter((record, index) => isAnswerable(record, jobs[index]));
    return new Set(answerable.map(({ responseId }) => responseId));
  }

  /** Shows tasks with the files that their answers came with, which a record does not hold. */
  async function showTasks(
    owner: ResponseTaskOwner,
    records: readonly StoredResponseRecord[],
    details: TaskDetails = {},
    answerable?: ReadonlySet<string>,
  ): Promise<Task[]> {
    const ended = details.artifacts === false ? [] : records.filter(isEnded);
    const files = await deps.tasks.files(
      owner,
      ended.map(({ responseId }) => responseId),
    );
    return records.map((record) =>
      toTask(record, {
        ...details,
        ...(answerable && { answerable: answerable.has(record.responseId) }),
        files: files.get(record.responseId),
        chatURL: `${appOrigin}/c/${encodeURIComponent(record.conversationId)}`,
      }),
    );
  }

  function createReader(req: ApiKeyAuthRequest, historyLength?: number): TaskReader {
    const owner = ownerOf(req);
    let service = deps.responses.service(req);
    const readRecord: TaskReader['readRecord'] = ({ responseId }) =>
      deps.tasks.find(owner, { responseId });
    return {
      readRecord,
      readJob: (record) => readJob(owner, record),
      async refresh(record) {
        const result = await service.lookup(owner, record.responseId);
        // The sign-in is recent for the first check only. Later ones ask who the owner is by then.
        service = deps.responses.service();
        return result?.ok ? readRecord(record) : null;
      },
      toTask: async (record, details) =>
        (await showTasks(owner, [record], { ...details, historyLength }))[0],
    };
  }

  async function findTask(req: ApiKeyAuthRequest, taskId: string): Promise<StoredResponseRecord> {
    const record = await deps.tasks.find(ownerOf(req), { responseId: taskId });
    if (!record) throw notFound();
    return record;
  }

  /** The task as it is now, once the right to read it is checked again. */
  async function readTask(
    req: ApiKeyAuthRequest,
    record: StoredResponseRecord,
    historyLength?: number,
  ): Promise<Task> {
    const reader = createReader(req, historyLength);
    const current = await reader.refresh(record);
    if (!current) throw notFound();
    const job = isEnded(current) ? undefined : await reader.readJob(current);
    const answerable = isAnswerable(current, job);
    return reader.toTask(current, { text: job?.preview, answerable });
  }

  /** Holds a place for a call that stays open, until its answer is sent or its client leaves. */
  function hold(req: ApiKeyAuthRequest, res: Response): void {
    const release = slots.take(ownerOf(req).sourceKeyId, exchangeOf(req).config);
    if (!release)
      throw new ServingError('TOO_MANY_STREAMS', 'Too many open calls. Close one or try later.');
    if (res.destroyed) return release();
    res.once('close', release);
  }

  async function follow(
    req: ApiKeyAuthRequest,
    res: Response,
    record: StoredResponseRecord,
    { durationMs, historyLength }: { durationMs: number; historyLength?: number },
    receive: (task: Task) => boolean | void,
  ): Promise<void> {
    const { config } = exchangeOf(req);
    const left = new AbortController();
    const abort = () => left.abort();
    res.once('close', abort);
    if (res.destroyed) abort();
    try {
      const updates = followTask(createReader(req, historyLength), record, {
        durationMs,
        signal: left.signal,
        recheckMs: config.keepAliveMs,
        intervalMs: config.streamIntervalMs,
      });
      for await (const task of updates) if (receive(task) === false) return;
    } finally {
      res.off('close', abort);
    }
  }

  async function sendStream(
    req: ApiKeyAuthRequest,
    res: Response,
    record: StoredResponseRecord,
    historyLength?: number,
  ): Promise<void> {
    const { config, id } = exchangeOf(req);
    let stop: (() => void) | undefined;
    let before: Task | undefined;
    try {
      await follow(req, res, record, { durationMs: config.maxStreamMs, historyLength }, (task) => {
        if (!stop) {
          setupStreamingResponse(res);
          stop = startSseKeepalive(res, config.keepAliveMs);
        }
        for (const event of diffTask(before, task))
          res.write(
            `data: ${JSON.stringify({ jsonrpc: '2.0', id, result: StreamResponse.toJSON(event) })}\n\n`,
          );
        before = task;
      });
    } finally {
      stop?.();
    }
    if (!before) throw notFound();
    if (!res.writableEnded) res.end();
  }

  /** Answers when the task ends or waits for a person, or with what there is when time is up. */
  async function sendSettled(
    req: ApiKeyAuthRequest,
    res: Response,
    record: StoredResponseRecord,
    historyLength?: number,
  ): Promise<void> {
    let last: Task | undefined;
    const durationMs = exchangeOf(req).config.maxWaitMs;
    await follow(req, res, record, { durationMs, historyLength }, (task) => {
      last = task;
      return !isWaiting(task);
    });
    if (res.destroyed) return;
    if (!last) throw notFound();
    sendResult(req, res, { task: Task.toJSON(last) });
  }

  async function sendList(req: ApiKeyAuthRequest, res: Response, call: ListCall): Promise<void> {
    const owner = ownerOf(req);
    const { limit, after, state, historyLength, artifacts } = call;
    const filter = {
      conversationId: call.contextId,
      updatedAfter: call.updatedAfter,
      statuses: state == null ? undefined : storedStatuses(state),
    };
    const [{ records, next }, totalSize] = await Promise.all([
      deps.tasks.list(owner, filter, { limit, after }),
      deps.tasks.count(owner, filter),
    ]);
    const answerable = await findAnswerable(owner, records);
    // States share a stored status, so the task itself decides which one it is in.
    const tasks = (
      await showTasks(owner, records, { historyLength, artifacts }, answerable)
    ).filter((task) => state == null || task.status?.state === state);
    const nextPageToken = next ? writeCursor(next) : '';
    const list = { tasks, totalSize, nextPageToken, pageSize: tasks.length };
    // The codec leaves out what is empty or zero, but the protocol requires these four.
    sendResult(req, res, Object.assign({ ...list }, ListTasksResponse.toJSON(list)));
  }

  async function sendCanceled(req: ApiKeyAuthRequest, res: Response, taskId: string) {
    const owner = ownerOf(req);
    const record = await findTask(req, taskId);
    if (isEnded(record)) throw new TaskNotCancelableError('The task has already ended.');
    const result = await deps.responses.service(req).cancel(owner, taskId);
    if (!result.ok) throw result.status === 404 ? notFound() : unavailable();
    const [task] = await showTasks(owner, [await findTask(req, taskId)]);
    sendResult(req, res, Task.toJSON(task));
  }

  const keyOf = ({ sourceKeyId, agentId }: ResponseTaskOwner, messageId: string): string =>
    `${A2A_TASK_PREFIX}${sha256(sourceKeyId, agentId, messageId)}`;

  /** The task that this message has already started, so that a repeated one starts no other. */
  async function findRepeated(owner: ResponseTaskOwner, { message }: SendCall) {
    const requestKey = keyOf(owner, message.id);
    const record = await deps.tasks.find(owner, { requestKey });
    if (!record) return undefined;
    const same =
      readTaskText(record) === message.text &&
      (!message.contextId || message.contextId === record.conversationId);
    if (!same) throw malformed('This message id was used for another message.');
    return record;
  }

  /** The answer a new message in a context follows, which is this key's own with this agent. */
  async function findPrevious(owner: ResponseTaskOwner, conversationId: string): Promise<string> {
    const latest = await deps.tasks.find(owner, { conversationId });
    if (!latest) throw notFound();
    if (!isEnded(latest)) throw unsupported('A task of this context has not ended yet.');
    const statuses = ['completed', 'incomplete'] as const;
    const answered = statuses.some((status) => status === latest.status)
      ? latest
      : await deps.tasks.find(owner, { conversationId, statuses });
    if (!answered) throw unsupported('This context has no answer to go on from. Start a new one.');
    return answered.responseId;
  }

  /** Reads a message to a task that waits. Only a question can be answered with one. */
  async function readAnswer(
    req: ApiKeyAuthRequest,
    { message }: SendCall,
    taskId: string,
  ): Promise<Pick<Exchange, 'record' | 'answer' | 'answered'>> {
    const found = await findTask(req, taskId);
    if (message.contextId && message.contextId !== found.conversationId) throw notFound();
    const reader = createReader(req);
    const record = await reader.refresh(found);
    if (!record) throw notFound();
    const job = await deps.jobs.getJobStore().getJob(taskId);
    const answered = job?.a2aAnswers?.split(' ') ?? [];
    if (answered.includes(sha256(message.id, message.text))) return { record };
    if (isEnded(record)) throw unsupported('The task has ended. Send a message without its id.');
    const action = readPendingAction(record);
    if (action?.payload.type === 'tool_approval')
      throw unsupported("Only the account's owner can approve this, in the browser.");
    if (action?.payload.type === 'tool_input')
      throw unsupported("Only the account's owner can answer this, in the browser.");
    if (action?.payload.type !== 'ask_user_question')
      throw unsupported('The task is not waiting for an answer.');
    const { actionId, payload } = action;
    if (!payload.questions) return { record, answered, answer: { actionId, answer: message.text } };
    // One message answers them all: which part belongs to which question is for the agent to read.
    const answers = Object.fromEntries(payload.questions.map(({ id }) => [id, message.text]));
    return { record, answered, answer: { actionId, answers } };
  }

  /** Lets the shared checks before a run answer in the words of this protocol. */
  function translateRefusals(req: ApiKeyAuthRequest, res: Response): void {
    const { id } = exchangeOf(req);
    const json = res.json.bind(res);
    res.json = (body) =>
      json(
        res.statusCode < 400
          ? body
          : { jsonrpc: '2.0', id, error: encodeRefusal(res.statusCode, body) },
      );
  }

  async function prepareSend(
    req: ApiKeyAuthRequest,
    res: Response,
    next: NextFunction,
    call: SendCall,
  ): Promise<void> {
    const owner = ownerOf(req);
    const exchange = exchangeOf(req);
    const { message } = call;
    message.text = await deps.redact(req, message.text);
    const request: ResponseRequest = {
      model: owner.agentId,
      input: message.text,
      store: true,
    };
    if (message.taskId) Object.assign(exchange, await readAnswer(req, call, message.taskId));
    else exchange.record = await findRepeated(owner, call);
    if (!deps.responses.isReady() && (exchange.answer || !exchange.record)) throw unavailable();
    if (call.reply !== 'now') hold(req, res);
    if (exchange.record && !exchange.answer) return reply(req, res, next);
    if (!exchange.record) {
      request.background = true;
      request.metadata = { [MESSAGE_ID_KEY]: message.id };
      if (message.contextId)
        request.previous_response_id = await findPrevious(owner, message.contextId);
    }
    // The checks before a run read a request of the Responses API, and so does the run.
    req.body = request;
    translateRefusals(req, res);
    next();
  }

  async function begin(req: ApiKeyAuthRequest, exchange: Exchange, call: SendCall): Promise<void> {
    const owner = ownerOf(req);
    const { answer, record, answered = [] } = exchange;
    if (answer && record) {
      const { responseId, generationCreatedAt } = record;
      const result = await deps.responses.submit(owner, responseId, answer);
      if (!result.ok) throw refuseAnswer(result);
      const a2aAnswers = [...answered, sha256(call.message.id, call.message.text)].join(' ');
      await deps.jobs
        .updateMetadata(responseId, { a2aAnswers }, generationCreatedAt)
        .catch(deps.onError);
      exchange.record = await findTask(req, responseId);
      return;
    }
    const envelope = createAgentRunEnvelope({
      protocol: 'responses',
      requestId: randomUUID(),
      receivedAt: Date.now(),
      principal: { id: owner.userId, tenantId: owner.tenantId },
      payload: req.body,
    });
    const requestKey = keyOf(owner, call.message.id);
    const result = await deps.responses
      .service(req)
      .create(envelope, requestKey, owner.sourceKeyId);
    // Two of the same message at once can both get here. One started the task, both get it.
    const task = await findRepeated(owner, call);
    if (!task) {
      const refused = !result.ok && (result.status === 403 || result.status === 404);
      throw refused ? notFound() : unavailable();
    }
    exchange.record = task;
  }

  const start: A2AHandler = async (req, res, next) => {
    const exchange = exchangeOf(req);
    try {
      if (exchange.call?.method !== 'send') throw new Error('A2A call starts no run');
      await begin(req, exchange, exchange.call);
    } catch (error) {
      return sendError(req, res, error);
    }
    next();
  };

  const reply = guarded(async (req, res) => {
    const { call, record } = exchangeOf(req);
    if (call?.method !== 'send' || !record) throw new Error('A2A call has no task');
    const { historyLength } = call;
    if (call.reply === 'stream') return sendStream(req, res, record, historyLength);
    if (call.reply === 'wait') return sendSettled(req, res, record, historyLength);
    sendResult(req, res, { task: Task.toJSON(await readTask(req, record, historyLength)) });
  });

  return {
    start,
    reply,
    gate: caught(async (req, res, next) => {
      const config = getServingConfig(await deps.getBaseConfig());
      if (!config) return sendMissing(res);
      exchanges.set(req, { config, id: null });
      next();
    }),
    signIn: (authenticate) =>
      caught(async (req, res, next) => {
        const json = res.json.bind(res);
        res.json = (body) => {
          // An account that is being deleted is no account to a caller.
          if (res.statusCode !== 401 && res.statusCode !== 409) return json(body);
          res.status(401).set('WWW-Authenticate', 'Bearer');
          return json({ error: { message: 'Unauthorized.', code: 'unauthorized' } });
        };
        await authenticate(req, res, (error?: unknown) => {
          res.json = json;
          next(error);
        });
      }),
    access: caught(async (req, res, next) => {
      const { user } = req;
      if (!isAgentOffered(req.config?.modelSpecs, req.params.agentId)) return sendMissing(res);
      const agent = await deps.getAgent({ id: req.params.agentId });
      // An agent with a runtime of its own would act there with the operator's credential.
      if (!user || !agent || agent.sdk_runtime != null) return sendMissing(res);
      const { getEffectivePermissions } = deps;
      const permissions = await getRemoteAgentPermissions(
        {
          getEffectivePermissions: ({ resourceId, ...query }) =>
            getEffectivePermissions({ ...query, resourceId: String(resourceId) }),
        },
        user.id,
        user.role,
        String(agent._id),
        user.idOnTheSource,
      );
      if (!hasPermissions(permissions, PermissionBits.VIEW)) return sendMissing(res);
      exchangeOf(req).agent = agent;
      next();
    }),
    card: (req, res) => {
      const { agent, config } = exchangeOf(req);
      if (!agent) return sendMissing(res);
      res.set('Cache-Control', 'private, no-cache');
      res.json(AgentCard.toJSON(buildServedCard(agent, { origin, provider: config.provider })));
    },
    read: guarded(async (req, res, next) => {
      const exchange = exchangeOf(req);
      exchange.id = readRpcId(req.body);
      const version = req.get(A2A_VERSION_HEADER);
      const call = readCall(req.body, version, exchange.config.maxMessageBytes);
      exchange.call = call;
      if (call.method === 'send') return prepareSend(req, res, next, call);
      if (call.method === 'list') return sendList(req, res, call);
      if (call.method === 'cancel') return sendCanceled(req, res, call.taskId);
      const record = await findTask(req, call.taskId);
      if (call.method === 'get') {
        const task = await readTask(req, record, call.historyLength);
        return sendResult(req, res, Task.toJSON(task));
      }
      if (isEnded(record)) throw unsupported('The task has ended.');
      hold(req, res);
      await sendStream(req, res, record);
    }),
    missing: (_req, res) => sendMissing(res),
    fail: (error, _req, res, next) => {
      deps.onError(error);
      if (res.headersSent) return next(error);
      res.status(500).json({ error: { message: 'The request failed.', code: 'internal_error' } });
    },
  };
}
