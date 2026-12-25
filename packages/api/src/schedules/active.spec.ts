import { logger } from '@librechat/data-schemas';
import type { ScheduleMethods } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types/http';
import { createActiveJobsHandler } from './active';

type ScheduledChat = Awaited<ReturnType<ScheduleMethods['getScheduledChats']>>[number];

const chat: ScheduledChat = { conversationId: 'chat-1', nextRunAt: new Date(0) };

async function ask(query: Record<string, string>, read: () => Promise<ScheduledChat[]>) {
  const jobs = { getActiveJobIdsForUser: jest.fn(async () => ['chat-2']) };
  const getScheduledChats = jest.fn(read);
  const json = jest.fn();
  const res = { json, status: jest.fn().mockReturnThis() };
  await createActiveJobsHandler({ jobs, getScheduledChats })(
    { user: { id: 'user-1', tenantId: 'tenant-1' }, query } as unknown as ServerRequest,
    res as unknown as Response,
  );
  return { jobs, json, getScheduledChats };
}

afterEach(() => jest.restoreAllMocks());

it('names the chats schedules write into when asked', async () => {
  const { jobs, json, getScheduledChats } = await ask({ scheduled: 'true' }, async () => [chat]);
  expect(jobs.getActiveJobIdsForUser).toHaveBeenCalledWith('user-1', 'tenant-1');
  expect(getScheduledChats).toHaveBeenCalledWith('user-1');
  expect(json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'], scheduled: [chat] });
});

it('reads no schedules when not asked', async () => {
  const { json, getScheduledChats } = await ask({}, async () => [chat]);
  expect(getScheduledChats).not.toHaveBeenCalled();
  expect(json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'] });
});

it('says that there are none, and leaves them out when they cannot be read', async () => {
  const none = await ask({ scheduled: 'true' }, async () => []);
  expect(none.json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'], scheduled: [] });

  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  const failed = await ask({ scheduled: 'true' }, async () => {
    throw new Error('prompt text');
  });
  expect(failed.json).toHaveBeenCalledWith({ activeJobIds: ['chat-2'] });
  expect(JSON.stringify(warn.mock.calls)).not.toContain('prompt text');
});
