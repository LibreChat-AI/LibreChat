import { Constants } from 'librechat-data-provider';
import type { MessageMethods } from '@librechat/data-schemas';
import {
  completionParent,
  isForegroundAppend,
  prepareForegroundAppend,
  resolveForegroundAppend,
} from './completionBranch';

const answer = (messageId: string, parentMessageId: string) => ({
  messageId,
  parentMessageId,
  isCreatedByUser: false,
});
const prompt = (messageId: string, parentMessageId: string) => ({
  ...answer(messageId, parentMessageId),
  isCreatedByUser: true,
});

const anchor = answer('anchor', 'root');
const wakeup = prompt('wakeup', 'anchor');
const reply = answer('reply', 'wakeup');

describe('completionParent', () => {
  it('chains behind the preceding wake-up on an unambiguous path', () => {
    expect(completionParent([anchor, wakeup, reply], 'anchor')).toEqual({
      status: 'ready',
      id: 'reply',
    });
  });

  it('does not treat the assistant before a user-only tip as available', () => {
    expect(completionParent([anchor, wakeup, reply, prompt('new', 'reply')], 'anchor')).toEqual({
      status: 'unsafe',
    });
  });

  it('does not decide between a wake-up and a user reply with the same parent', () => {
    expect(completionParent([anchor, wakeup, reply, prompt('new', 'anchor')], 'anchor')).toEqual({
      status: 'unsafe',
    });
  });

  it('does not reopen an older branch when the conversation moved elsewhere', () => {
    expect(completionParent([anchor, wakeup, reply, answer('other', 'root')], 'anchor')).toEqual({
      status: 'unsafe',
    });
  });
});

const marker = { event: { type: 'subagent.completion', occurredAt: new Date(0).toISOString() } };
const automatic = { ...wakeup, trigger: marker };

function foreground(
  rows: (typeof wakeup | typeof automatic)[],
  getJob: Parameters<typeof resolveForegroundAppend>[0]['getJob'] = async () => null,
  maxTurns?: number,
) {
  const getMessages = jest.fn(
    async (filter: { parentMessageId: string; 'trigger.event.type'?: { $in: string[] } }) =>
      rows
        .filter((row) => {
          const types = filter['trigger.event.type']?.$in;
          return (
            row.parentMessageId === filter.parentMessageId &&
            (!types || ('trigger' in row && types.includes(row.trigger.event.type)))
          );
        })
        .slice(0, 2),
  );
  const getEpoch = jest.fn(async () => 123);
  const result = resolveForegroundAppend({
    userId: 'user',
    conversationId: 'chat',
    parent: 'anchor',
    getMessages: getMessages as unknown as MessageMethods['getMessages'],
    getJob,
    getEpoch,
    maxTurns,
  });
  return { result, getEpoch, getMessages };
}

it('extends a completed wake-up when the browser submits its stale predecessor', async () => {
  const { result, getEpoch, getMessages } = foreground([automatic, reply]);
  await expect(result).resolves.toEqual({ parent: 'reply', epoch: 123 });
  expect(getEpoch.mock.invocationCallOrder[0]).toBeLessThan(
    getMessages.mock.invocationCallOrder[0],
  );
  expect(getMessages).toHaveBeenCalledWith(
    { user: 'user', conversationId: 'chat', parentMessageId: 'anchor' },
    expect.any(String),
    { sort: false, limit: 2 },
  );
});

it('does not replace an admitted wake-up even before its first row is persisted', async () => {
  await expect(
    foreground([], async () => ({ status: 'running', userMessage: automatic })).result,
  ).resolves.toEqual({ status: 'pending' });
  await expect(
    foreground([], async () => ({
      status: 'running',
      userMessage: { ...automatic, parentMessageId: 'another-branch' },
    })).result,
  ).resolves.toEqual({ parent: 'anchor', epoch: 123 });
});

it('does not follow ordinary user rows or clone an incomplete automatic turn', async () => {
  await expect(foreground([wakeup]).result).resolves.toEqual({ parent: 'anchor', epoch: 123 });
  await expect(foreground([automatic]).result).resolves.toEqual({ status: 'ambiguous' });
  await expect(foreground([automatic, prompt('other', 'anchor')]).result).resolves.toEqual({
    status: 'ambiguous',
  });
});

it('checks for automatic turns beyond two ordinary branches before accepting the parent', async () => {
  const manual = [prompt('first', 'anchor'), prompt('second', 'anchor')];
  await expect(foreground(manual).result).resolves.toEqual({ parent: 'anchor', epoch: 123 });
  for (const type of ['subagent.completion', 'background-tool.completion']) {
    const child = { ...wakeup, trigger: { event: { ...marker.event, type } } };
    await expect(foreground([...manual, child]).result).resolves.toEqual({ status: 'ambiguous' });
  }
});

it('recognizes normal browser submissions but not intentional edits or explicit fences', () => {
  const body = {
    messageId: 'user',
    parentMessageId: 'anchor',
    overrideUserMessageId: `user${Constants.COMMON_DIVIDER}0`,
  };
  expect(isForegroundAppend({ body })).toBe(true);
  expect(isForegroundAppend({ body: { ...body, isEdited: true } })).toBe(false);
  expect(isForegroundAppend({ body: { ...body, expectedPredecessorCreatedAt: 123 } })).toBe(false);
});

it('honors a live completion barrier and uses the recovered job state on retry', async () => {
  const req = { body: { parentMessageId: 'anchor' } };
  const job = {
    status: 'complete' as const,
    metadata: { userMessage: automatic, terminalPersistencePending: true },
  };
  const getJob = jest
    .fn()
    .mockResolvedValueOnce(job)
    .mockResolvedValueOnce({
      ...job,
      metadata: { ...job.metadata, terminalPersistencePending: false },
    });
  const input = {
    req,
    userId: 'owner',
    conversationId: 'chat',
    parent: 'anchor',
    isNewConvo: false,
    isRecoveredSteerRequest: false,
    getEpoch: async () => 123,
    getMessages: async () => [],
    getJob,
  };
  await expect(prepareForegroundAppend(input)).rejects.toMatchObject({ code: 'SERVER_NOT_READY' });
  await expect(prepareForegroundAppend(input)).resolves.toEqual({ parent: 'anchor', epoch: 123 });
});

it('bounds stale append traversal using the configured limit', async () => {
  const rows = [
    automatic,
    reply,
    { ...automatic, messageId: 'second', parentMessageId: 'reply' },
    answer('tip', 'second'),
  ];
  await expect(foreground(rows, undefined, 1).result).resolves.toEqual({ status: 'ambiguous' });
  await expect(foreground(rows, undefined, 2).result).resolves.toEqual({
    parent: 'tip',
    epoch: 123,
  });
});
