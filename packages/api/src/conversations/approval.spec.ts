import mongoose from 'mongoose';
import { randomUUID } from 'crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { ConversationMethods } from '@librechat/data-schemas';
import type { CodeApprovalMode } from 'librechat-data-provider';
import type { Response } from 'express';
import type {
  AttachedCodeEnvironmentPolicySettings,
  CodeApprovalModeRun,
} from '~/agents/hitl/byom';
import type { TurnConversationRequest } from './save';
import type { ServerRequest } from '~/types';
import {
  getStartedCodeApprovalMode,
  getRunningCodeApprovalMode,
  createLiveCodeApprovalMode,
  resolveAttachedCodeApprovalMode,
  createAttachedCodeEnvironmentPolicyHook,
  createConversationCodeApprovalModeSource,
  getCodeApprovalModeSince,
} from '~/agents/hitl/byom';
import { getConversationWriteContext, saveTurnConversation } from './save';
import { createCodeApprovalModeHandler } from './approval';

type Store = Pick<
  ConversationMethods,
  | 'getConvo'
  | 'saveConvo'
  | 'changeConvoCodeApprovalMode'
  | 'getConvoCodeApprovalMode'
  | 'recordTurnCodeApprovalMode'
>;

let mongoServer: MongoMemoryServer;
let store: Store;

const signal = new AbortController().signal;
const agentId = 'attached-agent';
const policy: AttachedCodeEnvironmentPolicySettings = {
  configSchema: {
    permissions: {
      fileWrite: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
      commandExecution: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
    },
  },
};
const settings = new Map([[agentId, policy]]);
const bash = { toolName: 'bash_tool', executingAgentId: agentId, toolInput: {} } as never;

interface MockResponse {
  statusCode: number;
  body: unknown;
  status: jest.Mock;
  json: jest.Mock;
}

function mockResponse(): Response & MockResponse {
  const res: MockResponse = {
    statusCode: 200,
    body: undefined,
    status: jest.fn((statusCode: number) => {
      res.statusCode = statusCode;
      return res;
    }),
    json: jest.fn((body: unknown) => {
      res.body = body;
      return res;
    }),
  };
  return res as unknown as Response & MockResponse;
}

async function pick(
  userId: string,
  conversationId: string,
  mode: unknown,
): Promise<Response & MockResponse> {
  const res = mockResponse();
  const req = {
    user: { id: userId } as ServerRequest['user'],
    params: { conversationId },
    body: { mode },
  } as Partial<ServerRequest> as ServerRequest;
  await createCodeApprovalModeHandler(store)(req, res);
  return res;
}

async function createConversation(userId: string, codeApprovalMode: CodeApprovalMode) {
  const conversationId = randomUUID();
  await store.saveConvo(
    { userId },
    { conversationId, endpoint: 'agents', agent_id: 'agent_1', codeApprovalMode },
    { context: 'approval.spec seed' },
  );
  return conversationId;
}

/** The hook `createRun` builds for a run its owner follows, reading this conversation. */
function followingHook(
  userId: string,
  conversationId: string,
  mode: CodeApprovalMode,
  run: CodeApprovalModeRun = {
    jobCreatedAt: Date.now(),
    conversationId,
    options: { req: { user: { id: userId } } },
  },
) {
  const source = createConversationCodeApprovalModeSource({
    follows: true,
    run,
    read: store.getConvoCodeApprovalMode,
  });
  const initial = resolveAttachedCodeApprovalMode(mode, settings.values());
  return createAttachedCodeEnvironmentPolicyHook(
    new Set(settings.keys()),
    settings,
    initial,
    true,
    source && createLiveCodeApprovalMode({ initial, source, policies: [...settings.values()] }),
  );
}

/** A later write of a turn that started at `since` under `mode`. */
async function saveTurn(
  userId: string,
  conversationId: string,
  mode: CodeApprovalMode,
  since: number,
  resolved?: TurnConversationRequest['resolvedConversation'],
) {
  const req: TurnConversationRequest = {
    user: { id: userId },
    body: {},
    resolvedConversation: resolved ?? null,
  };
  await saveTurnConversation(store, {
    req,
    ctx: getConversationWriteContext(req),
    conversationId,
    endpoint: 'agents',
    endpointOptions: { agent_id: 'agent_1', codeApprovalMode: mode },
    initialized: true,
    codeApprovalModeSince: since,
    context: 'approval.spec turn',
  });
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  const methods = createMethods(mongoose);
  store = {
    getConvo: methods.getConvo,
    saveConvo: methods.saveConvo,
    changeConvoCodeApprovalMode: methods.changeConvoCodeApprovalMode,
    getConvoCodeApprovalMode: methods.getConvoCodeApprovalMode,
    recordTurnCodeApprovalMode: methods.recordTurnCodeApprovalMode,
  };
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await mongoose.models.Conversation.deleteMany({});
});

describe('picking a code approval mode for a saved conversation', () => {
  it('stores the pick, so a reload opens on it', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');

    const res = await pick(userId, conversationId, 'fullAccess');

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ conversationId, codeApprovalMode: 'fullAccess' });
    const reloaded = await store.getConvo(userId, conversationId);
    expect(reloaded?.codeApprovalMode).toBe('fullAccess');
    /** The stamp stays private: an ordinary read never carries it to the browser. */
    expect(reloaded).not.toHaveProperty('codeApprovalModeChangedAt');
  });

  it("never changes another user's conversation", async () => {
    const owner = new mongoose.Types.ObjectId().toString();
    const intruder = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(owner, 'ask');

    const res = await pick(intruder, conversationId, 'fullAccess');

    expect(res.statusCode).toBe(404);
    expect((await store.getConvo(owner, conversationId))?.codeApprovalMode).toBe('ask');
    expect(await store.getConvoCodeApprovalMode(owner, conversationId)).toEqual({ mode: 'ask' });
  });

  it.each([undefined, 'yolo', 3])('refuses %s as a mode', async (mode) => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');

    const res = await pick(userId, conversationId, mode);

    expect(res.statusCode).toBe(400);
    expect((await store.getConvo(userId, conversationId))?.codeApprovalMode).toBe('ask');
  });
});

describe('a run its owner follows', () => {
  it('stops asking once the owner widens the mode mid-run', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const hook = followingHook(userId, conversationId, 'ask');

    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'ask' });
    await pick(userId, conversationId, 'fullAccess');

    await expect(hook(bash, signal)).resolves.toEqual({ decision: 'allow' });
  });

  it('asks again on the very next call once the owner narrows the mode', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'fullAccess');
    const hook = followingHook(userId, conversationId, 'fullAccess');

    await expect(hook(bash, signal)).resolves.toEqual({ decision: 'allow' });
    await pick(userId, conversationId, 'ask');

    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'ask' });
  });

  it('keeps its own mode over a choice stored before it started', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    await store.changeConvoCodeApprovalMode(userId, conversationId, 'ask');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const hook = followingHook(userId, conversationId, 'fullAccess');

    await expect(hook(bash, signal)).resolves.toEqual({ decision: 'allow' });
  });

  it("does not follow another user's choice for a conversation it does not own", async () => {
    const owner = new mongoose.Types.ObjectId().toString();
    const intruder = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(owner, 'ask');
    const hook = followingHook(owner, conversationId, 'ask');

    await pick(intruder, conversationId, 'fullAccess');

    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'ask' });
  });
});

describe('the mode a client attaching to a run is told', () => {
  const runOf = (userId: string, conversationId: string, createdAt: number) => ({
    createdAt,
    metadata: {
      userId,
      conversationId,
      codeApprovalMode: getStartedCodeApprovalMode(undefined),
    },
  });
  const running = (run: ReturnType<typeof runOf>) =>
    getRunningCodeApprovalMode({ job: run, active: true, read: store.getConvoCodeApprovalMode });

  it('is ask for a turn sent without a mode, whatever the conversation stored before it', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    await pick(userId, conversationId, 'fullAccess');
    await new Promise((resolve) => setTimeout(resolve, 5));

    await expect(running(runOf(userId, conversationId, Date.now()))).resolves.toBe('ask');
  });

  it('is the mode the run follows once its owner picks one', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const run = runOf(userId, conversationId, Date.now());
    const hook = followingHook(userId, conversationId, 'ask');

    await pick(userId, conversationId, 'fullAccess');

    await expect(running(run)).resolves.toBe('fullAccess');
    await expect(hook(bash, signal)).resolves.toEqual({ decision: 'allow' });
  });
});

describe("a turn's later writes", () => {
  it('leave a mode the owner chose while the turn ran', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const since = Date.now() - 1_000;

    await pick(userId, conversationId, 'fullAccess');
    await saveTurn(userId, conversationId, 'ask', since);

    expect((await store.getConvo(userId, conversationId))?.codeApprovalMode).toBe('fullAccess');
  });

  it('leave the pick even when the turn last read the mode it started with', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const resolved = await store.getConvo(userId, conversationId);
    const since = Date.now() - 1_000;

    await pick(userId, conversationId, 'acceptEdits');
    await saveTurn(userId, conversationId, 'ask', since, resolved);

    expect((await store.getConvo(userId, conversationId))?.codeApprovalMode).toBe('acceptEdits');
  });

  it('still record the mode a turn was sent with over an earlier pick', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    await pick(userId, conversationId, 'acceptEdits');
    await new Promise((resolve) => setTimeout(resolve, 5));

    await saveTurn(userId, conversationId, 'fullAccess', Date.now());

    expect((await store.getConvo(userId, conversationId))?.codeApprovalMode).toBe('fullAccess');
  });
});

describe('a turn that starts after it was sent', () => {
  /** What the server hands the run: when the message was sent, and a job that starts now. */
  const queued = (userId: string, conversationId: string, sentAt: number) => ({
    jobCreatedAt: Date.now() + 1,
    conversationId,
    options: { req: { user: { id: userId }, body: { codeApprovalModeSentAt: sentAt } } },
  });

  it.each([
    ['ask', 'fullAccess'],
    ['fullAccess', 'ask'],
  ] as const)('keeps %s, which its owner chose after sending with %s', async (chosen, sent) => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, sent);
    const sentAt = Date.now();
    await pick(userId, conversationId, chosen);

    const since = getCodeApprovalModeSince(queued(userId, conversationId, sentAt));
    await saveTurn(userId, conversationId, sent, since as number);

    expect((await store.getConvo(userId, conversationId))?.codeApprovalMode).toBe(chosen);
  });

  const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

  it.each([
    ['ask', 'fullAccess', { decision: 'allow' }],
    ['fullAccess', 'ask', { decision: 'ask' }],
    ['fullAccess', 'fullAccess', { decision: 'allow' }],
  ] as const)(
    'sent in %s, runs in %s, which its owner chose before it started',
    async (sent, chosen, answer) => {
      const userId = new mongoose.Types.ObjectId().toString();
      const conversationId = await createConversation(userId, sent);
      const run = queued(userId, conversationId, Date.now());
      await pick(userId, conversationId, chosen);
      await wait();

      const hook = followingHook(userId, conversationId, sent, run);
      await expect(hook(bash, signal)).resolves.toMatchObject(answer);
    },
  );

  it('follows a choice made while it already runs, in both directions', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const hook = followingHook(
      userId,
      conversationId,
      'ask',
      queued(userId, conversationId, Date.now()),
    );
    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'ask' });
    await pick(userId, conversationId, 'fullAccess');
    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'allow' });
    await pick(userId, conversationId, 'ask');
    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'ask' });
  });

  it('keeps the mode it was sent with when its owner chose before sending, or not at all', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const run = () => queued(userId, conversationId, Date.now());
    const untouched = followingHook(userId, conversationId, 'fullAccess', run());
    await expect(untouched(bash, signal)).resolves.toMatchObject({ decision: 'allow' });
    await pick(userId, conversationId, 'ask');
    await wait();
    const later = followingHook(userId, conversationId, 'fullAccess', run());
    await expect(later(bash, signal)).resolves.toMatchObject({ decision: 'allow' });
  });

  it('does not count a mode that a finished turn stored', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'ask');
    const sentAt = Date.now();
    await saveTurn(userId, conversationId, 'fullAccess', sentAt);
    const hook = followingHook(
      userId,
      conversationId,
      'ask',
      queued(userId, conversationId, sentAt),
    );
    await expect(hook(bash, signal)).resolves.toMatchObject({ decision: 'ask' });
  });

  it('records the mode it was sent with over an older choice', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const conversationId = await createConversation(userId, 'acceptEdits');
    await pick(userId, conversationId, 'ask');

    const since = getCodeApprovalModeSince(queued(userId, conversationId, Date.now() + 1));
    await saveTurn(userId, conversationId, 'fullAccess', since as number);

    expect((await store.getConvo(userId, conversationId))?.codeApprovalMode).toBe('fullAccess');
  });
});
