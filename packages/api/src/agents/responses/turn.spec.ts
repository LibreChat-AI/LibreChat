import mongoose from 'mongoose';
import { RetentionMode } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import type { Request, Response as HttpResponse } from 'express';
import type { ResponsePersistenceDependencies } from './foreground';
import type { ServerRequest } from '~/types';
import {
  createResponseContext,
  buildAggregatedResponse,
  createResponseAggregator,
} from './service';
import { createResponseExecutionRuntime } from './runtime';
import { createResponseTurn } from './turn';

const owner = { userId: '507f1f77bcf86cd799439011', tenantId: 'turns' };
const conversationId = '43528be3-42bb-47b8-b0e8-7cc02ef32f45';
const parentMessageId = '00000000-0000-0000-0000-000000000000';
const scoped = <T>(work: () => Promise<T>) => tenantStorage.run(owner, work);

let mongo: MongoMemoryServer;
let db: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  await mongoose.models.Message.init();
});
beforeEach(() =>
  scoped(async () => {
    await mongoose.models.Message.deleteMany({});
    await mongoose.models.Conversation.deleteMany({});
  }),
);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

/** A turn that is ready for its model, and what its run tracks. */
function begin({ store = true, aborted = false, responseId = 'resp_turn' } = {}) {
  const request = {
    user: { id: owner.userId },
    body: { isTemporary: true },
    config: {
      interfaceConfig: { retentionMode: RetentionMode.TEMPORARY, temporaryChatRetention: 24 },
    },
  } as ServerRequest;
  const response = {} as HttpResponse;
  const runtime = createResponseExecutionRuntime(request as Request, response, {
    describeFailure: () => 'failed',
    getMessage: db.getMessage,
  });
  const context = createResponseContext({ model: 'agent', input: 'Hi', store }, responseId);
  const logger = { error: jest.fn() };
  const turn = createResponseTurn({ runtime, context, requestedStore: store, logger });
  const saveMessage = jest.fn<
    ReturnType<ResponsePersistenceDependencies['saveMessage']>,
    Parameters<ResponsePersistenceDependencies['saveMessage']>
  >(async (...args) => {
    const saved = await db.saveMessage(...args);
    return saved ? { conversationId: saved.conversationId, messageId: saved.messageId } : null;
  });
  const deps: ResponsePersistenceDependencies = {
    saveMessage,
    saveConvo: jest.fn(db.saveConvo),
    announceReply: jest.fn().mockResolvedValue(undefined),
    resolveTitle: () => 'New Chat',
    traceFields: jest.fn().mockResolvedValue({}),
  };
  const input = {
    agents: [],
    request,
    conversationId,
    agentId: 'agent',
    agent: { id: 'agent', name: 'Agent' },
    messages: [{ role: 'user' as const, content: 'Hi', messageId: 'question', parentMessageId }],
    parentMessageId: 'question',
  };
  const answer = () => buildAggregatedResponse(context, createResponseAggregator());
  const onUnanswered = jest.fn();
  turn.open({ ...input, written: answer, onUnanswered }, deps);

  const tracked: Promise<unknown>[] = [];
  const controller = new AbortController();
  if (aborted) controller.abort();
  const execution = {
    signal: controller.signal,
    track: <T>(write: Promise<T>) => {
      tracked.push(write);
      return write;
    },
    trackCompletionWrite: jest.fn(),
    openAnswer: jest.fn(),
    announceChat: jest.fn(async () => {}),
  };
  const run = { getInterrupt: () => undefined };
  const stage = () =>
    turn.stage(
      {
        ...input,
        run: run as never,
        execution: execution as never,
        response: answer(),
        transport: { type: 'json', response },
      },
      deps,
    );
  return { turn, deps, saveMessage, execution, tracked, stage, logger, onUnanswered };
}

const questions = () =>
  scoped(() => mongoose.models.Message.find({ isCreatedByUser: true }).lean<object[]>());

/** What a row says, without when and under which id it was written. */
const said = ([row]: object[]) => {
  const {
    _id,
    createdAt: _created,
    updatedAt: _updated,
    expiredAt,
    ...rest
  } = row as Record<string, unknown>;
  expect(expiredAt).toBeInstanceOf(Date);
  return rest;
};

it('writes the question once, also when the early write is slower than the run', () =>
  scoped(async () => {
    const { turn, deps, saveMessage, execution, tracked, stage } = begin();
    let release = () => {};
    let reached = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const writing = new Promise<void>((resolve) => (reached = resolve));
    const save = saveMessage.getMockImplementation()!;
    saveMessage.mockImplementationOnce(async (...args) => {
      reached();
      await held;
      return save(...args);
    });
    turn.ask(execution, deps);
    turn.ask(execution, deps);
    await stage();
    turn.beforeSettle(execution, undefined);
    await writing;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(saveMessage).toHaveBeenCalledTimes(1);
    release();
    await Promise.all(tracked);
    expect(saveMessage.mock.calls.map(([, { messageId }]) => messageId)).toEqual([
      'question',
      'resp_turn',
    ]);
    expect(await questions()).toHaveLength(1);
  }));

it('writes the same early as at the end, with the same retention', () =>
  scoped(async () => {
    const early = begin();
    early.turn.ask(early.execution, early.deps);
    await Promise.all(early.tracked);
    const first = said(await questions());

    await mongoose.models.Message.deleteMany({});
    const late = begin();
    await late.stage();
    late.turn.beforeSettle(late.execution, undefined);
    await Promise.all(late.tracked);
    expect(said(await questions())).toEqual(first);
    expect(first).toMatchObject({ isTemporary: true });
  }));

it('tells open pages of the run once its question can be read', () =>
  scoped(async () => {
    const { turn, deps, execution, tracked, logger } = begin();
    let readable = 0;
    execution.announceChat.mockImplementationOnce(async () => {
      readable = (await questions()).length;
      throw new Error('no job store');
    });
    turn.ask(execution, deps);
    expect(execution.announceChat).not.toHaveBeenCalled();
    await Promise.all(tracked);
    expect(readable).toBe(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
  }));

it('leaves the question to the end of the run when the early write fails', () =>
  scoped(async () => {
    const { turn, deps, saveMessage, execution, tracked, stage, logger } = begin();
    saveMessage.mockRejectedValueOnce(new Error('no database'));
    turn.ask(execution, deps);
    await Promise.all(tracked);
    expect(await questions()).toHaveLength(0);
    expect(execution.announceChat).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    await stage();
    turn.beforeSettle(execution, undefined);
    await Promise.all(tracked);
    expect(await questions()).toHaveLength(1);
  }));

it.each([
  ['is not to be stored', { store: false }],
  ['was stopped already', { aborted: true }],
])('writes nothing early for a run that %s', (_label, options) =>
  scoped(async () => {
    const { turn, deps, execution, tracked } = begin(options);
    turn.ask(execution, deps);
    expect(tracked).toHaveLength(0);
    expect(execution.announceChat).not.toHaveBeenCalled();
    expect(deps.saveConvo).not.toHaveBeenCalled();
  }),
);

it.each([
  ['error', true],
  ['aborted', true],
  ['complete', false],
  [undefined, false],
] as const)('says that a question got no answer when its run ends as %s', (outcome, told) =>
  scoped(async () => {
    const { turn, deps, execution, tracked, onUnanswered } = begin();
    const ended = { terminalOutcome: outcome } as never;
    await turn.hooks.afterSettle(ended, undefined);
    expect(onUnanswered).not.toHaveBeenCalled();
    turn.ask(execution, deps);
    await Promise.all(tracked);
    await turn.hooks.afterSettle(ended, undefined);
    expect(onUnanswered).toHaveBeenCalledTimes(told ? 1 : 0);
  }),
);
