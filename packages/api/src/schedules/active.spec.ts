import { logger } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { createActiveJobsHandler } from './active';

type ScheduledChat = Awaited<ReturnType<ScheduleMethods['getScheduledChat']>>;

const plan: ScheduledChat = { nextRunAt: new Date(0), running: true };

async function ask(
  query: ServerRequest['query'],
  read: () => Promise<ScheduledChat>,
  answering: Record<string, string[]> = {},
) {
  const jobs = {
    getActiveChatsForUser: jest.fn(async () => ({ activeJobIds: ['chat-2'], answering })),
  };
  const getScheduledChat = jest.fn(read);
  const json = jest.fn();
  const res = { json, status: jest.fn().mockReturnThis() };
  await createActiveJobsHandler({ jobs, getScheduledChat })(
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
