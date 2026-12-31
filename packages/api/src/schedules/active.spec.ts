import { logger } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { BackgroundTaskRegistryClass } from '~/agents/background';
import { createActiveJobsHandler } from './active';

type ScheduledChat = Awaited<ReturnType<ScheduleMethods['getScheduledChat']>>;

const plan: ScheduledChat = { nextRunAt: new Date(0), running: true };

async function ask(
  query: ServerRequest['query'],
  read: () => Promise<ScheduledChat>,
  answering: Record<string, string[]> = {},
  waitingJobIds: string[] = [],
  stoppableRunIds?: string[],
) {
  const jobs = {
    getActiveChatsForUser: jest.fn(async () => ({
      activeJobIds: ['chat-2'],
      waitingJobIds,
      answering,
      stoppableRunIds,
    })),
  };
  const getScheduledChat = jest.fn(read);
  const json = jest.fn();
  const res = { json, status: jest.fn().mockReturnThis() };
  await createActiveJobsHandler({
    jobs,
    getScheduledChat,
    background: new BackgroundTaskRegistryClass(),
    getChildren: () => ({ unstreamedChats: () => [] }),
    getListedChatIds: jest.fn(),
  })(
    { user: { id: 'user-1', tenantId: 'tenant-1' }, query } as unknown as ServerRequest,
    res as unknown as Response,
  );
  return { jobs, json, getScheduledChat };
}

afterEach(() => jest.restoreAllMocks());

it('says what schedules plan for the chat it is asked about', async () => {
  const { jobs, json, getScheduledChat } = await ask({ scheduled: 'chat-1' }, async () => plan);
  expect(jobs.getActiveChatsForUser).toHaveBeenCalledWith('user-1', 'tenant-1');
  expect(getScheduledChat).toHaveBeenCalledWith('user-1', 'chat-1');
  expect(json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'], scheduled: plan });
});

it('reads no schedules for an ordinary poll or anything but an id', async () => {
  for (const query of [{}, { scheduled: '' }, { scheduled: { $ne: '' } }, { scheduled: ['a'] }]) {
    const { json, getScheduledChat } = await ask(query, async () => plan);
    expect(getScheduledChat).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'] });
  }
});

it('names the chats that runs with a stream of their own write into', async () => {
  const { json } = await ask({}, async () => plan, { 'chat-3': ['resp_1'] });
  expect(json).toHaveBeenCalledWith({
    activeJobIds: ['chat-2'],
    answering: { 'chat-3': ['resp_1'] },
  });
});

it('names the runs that can be stopped from the page', async () => {
  const { json } = await ask({}, async () => plan, { 'chat-3': ['resp_1'] }, [], ['resp_1']);
  expect(json).toHaveBeenCalledWith({
    activeJobIds: ['chat-2'],
    answering: { 'chat-3': ['resp_1'] },
    stoppableRunIds: ['resp_1'],
  });
});

it('says that nothing is planned, and leaves the plan out when it cannot be read', async () => {
  const none = await ask({ scheduled: 'chat-1' }, async () => ({}));
  expect(none.json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'], scheduled: {} });

  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  const failed = await ask({ scheduled: 'chat-1' }, async () => {
    throw new Error('prompt text');
  });
  expect(failed.json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'] });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('prompt text');
});

it('includes waitingJobIds only when at least one chat waits for an answer', async () => {
  const waiting = await ask({}, async () => plan, {}, ['chat-2']);
  expect(waiting.json).toHaveBeenCalledWith({
    activeJobIds: ['chat-2'],
    waitingJobIds: ['chat-2'],
  });

  const none = await ask({}, async () => plan, {}, []);
  expect(none.json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'] });
});

it('rejects unauthenticated requests before reading active jobs', async () => {
  const jobs = { getActiveChatsForUser: jest.fn() };
  const getScheduledChat = jest.fn();
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  await createActiveJobsHandler({
    jobs,
    getScheduledChat,
    background: new BackgroundTaskRegistryClass(),
    getChildren: () => ({ unstreamedChats: () => [] }),
    getListedChatIds: jest.fn(),
  })({ query: {} } as unknown as ServerRequest, { status, json } as unknown as Response);
  expect(status).toHaveBeenCalledWith(401);
  expect(jobs.getActiveChatsForUser).not.toHaveBeenCalled();
});

it('merges owned helpers and running tools, without leaking other scopes or retaining failures', async () => {
  const background = new BackgroundTaskRegistryClass();
  const start = (conversationId: string, userId = 'owner', tenantId = 'team') => {
    const task = background.create({
      userId,
      tenantId,
      conversationId,
      taskId: conversationId,
      toolCallId: 'call',
      toolName: 'build',
    });
    if ('atCapacity' in task) throw new Error('test task did not start');
  };
  start('local');
  start('stopped');
  start('removed');
  start('helper');
  start('foreign', 'other');
  start('tenant', 'owner', 'other');
  const json = jest.fn();
  const poll = createActiveJobsHandler({
    background,
    getChildren: () => ({ unstreamedChats: () => ['helper'] }),
    getScheduledChat: jest.fn(),
    jobs: {
      getActiveChatsForUser: async () => ({
        activeJobIds: ['foreground'],
        waitingJobIds: [],
        besideJobIds: ['helper'],
        answering: {},
      }),
    },
    getListedChatIds: async (owner, ids, tenant) =>
      owner === 'owner' && tenant === 'team' ? ids.filter((id) => id !== 'removed') : [],
  });
  const read = () =>
    poll(
      { user: { id: 'owner', tenantId: 'team' }, query: {} } as unknown as ServerRequest,
      { json } as unknown as Response,
    );
  await read();
  expect(json).toHaveBeenLastCalledWith({
    activeJobIds: ['foreground'],
    besideJobIds: ['helper', 'local', 'stopped'],
  });
  background.fail('owner', 'local', 'local', 'failed');
  background.cancel('owner', 'stopped', 'stopped', 'cancelled');
  await read();
  expect(json).toHaveBeenLastCalledWith({ activeJobIds: ['foreground'], besideJobIds: ['helper'] });
});

it('normalizes empty tenant ids and prunes replaced, dropped, or shutdown-drained tasks', async () => {
  const background = new BackgroundTaskRegistryClass();
  const created = background.create({
    userId: 'owner',
    tenantId: '',
    conversationId: 'chat-a',
    taskId: 'same-id',
    toolCallId: 'call-1',
    toolName: 'build',
  });
  if ('atCapacity' in created) throw new Error('test task did not start');
  expect(background.runningChats('owner', undefined)).toEqual(['chat-a']);

  const replaced = background.create({
    userId: 'owner',
    tenantId: undefined,
    conversationId: 'chat-a',
    taskId: 'same-id',
    toolCallId: 'call-2',
    toolName: 'build',
  });
  if ('atCapacity' in replaced) throw new Error('replacement task did not start');
  background.complete('owner', 'chat-a', 'same-id', { content: 'done' });
  expect(background.runningChats('owner', '')).toEqual([]);

  const shutting = background.create({
    userId: 'owner',
    conversationId: 'chat-shutdown',
    taskId: 'shut-1',
    toolCallId: 'call-3',
    toolName: 'build',
  });
  if ('atCapacity' in shutting) throw new Error('shutdown task did not start');
  let settleHandle: () => void = () => undefined;
  background.trackShutdown(shutting.task, {
    settled: new Promise<void>((resolve) => {
      settleHandle = resolve;
    }),
    interrupt: () => undefined,
    flush: async () => {
      settleHandle();
    },
  });
  await background.drainForShutdown({
    deadlineAt: Date.now() + 50,
    interruptGraceMs: 0,
    flushReserveMs: 0,
    reason: 'shutdown',
  });
  expect(background.runningChats('owner')).toEqual([]);
});
