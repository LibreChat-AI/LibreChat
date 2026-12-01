import type { Response } from 'express';
import { createSavedConversationsHandler, SAVED_CONVERSATIONS_MAX } from './saved';

function response() {
  const res = { statusCode: 0, body: undefined as unknown } as {
    statusCode: number;
    body: unknown;
    status: (code: number) => typeof res;
    json: (body: unknown) => typeof res;
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  return res;
}

const stored = new Map([
  ['c-saved', { conversationId: 'c-saved', isShared: true, title: 'kept out of the answer' }],
  ['c-other', { conversationId: 'c-other' }],
]);

function setup(getConvosQueried = jest.fn()) {
  getConvosQueried.mockImplementation(
    async (_user: string, ids: Array<{ conversationId: string }>) => ({
      conversations: ids
        .map(({ conversationId }) => stored.get(conversationId))
        .filter((row) => row != null),
    }),
  );
  const logger = { error: jest.fn() };
  const handler = createSavedConversationsHandler({ getConvosQueried, logger });
  const call = async (ids: unknown, user: { id: string } | null = { id: 'u1' }) => {
    const res = response();
    await handler({ query: { ids }, user: user ?? undefined }, res as unknown as Response);
    return res;
  };
  return { call, getConvosQueried, logger };
}

describe('GET /api/convos/saved', () => {
  it('answers 200 with only the saved ids, and an unwritten chat as simply absent', async () => {
    const { call, getConvosQueried } = setup();
    const res = await call('c-saved,c-unwritten');
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ conversations: [{ conversationId: 'c-saved', isShared: true }] });
    expect(getConvosQueried).toHaveBeenCalledWith(
      'u1',
      [{ conversationId: 'c-saved' }, { conversationId: 'c-unwritten' }],
      null,
      2,
    );
  });

  it('answers 200 with an empty list when none is saved yet', async () => {
    const { call } = setup();
    const res = await call('c-unwritten');
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ conversations: [] });
  });

  it('reads ids repeated or comma-separated, once each, and sends a missing share flag as false', async () => {
    const { call, getConvosQueried } = setup();
    const res = await call(['c-other', 'c-saved,c-other']);
    expect(getConvosQueried.mock.calls[0][1]).toEqual([
      { conversationId: 'c-other' },
      { conversationId: 'c-saved' },
    ]);
    expect(res.body).toEqual({
      conversations: [
        { conversationId: 'c-other', isShared: false },
        { conversationId: 'c-saved', isShared: true },
      ],
    });
  });

  it.each([
    ['no ids', undefined],
    ['an empty value', ''],
    ['a malformed id', 'c-saved,../etc'],
    ['a non-string value', [{ id: 'c-saved' }]],
    [
      'more ids than allowed',
      Array.from({ length: SAVED_CONVERSATIONS_MAX + 1 }, (_, i) => `c${i}`).join(','),
    ],
  ])('refuses %s with 400 and asks nothing', async (_label, ids) => {
    const { call, getConvosQueried } = setup();
    const res = await call(ids);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_ids' });
    expect(getConvosQueried).not.toHaveBeenCalled();
  });

  it('refuses a request without a user', async () => {
    const { call, getConvosQueried } = setup();
    const res = await call('c-saved', null);
    expect(res.statusCode).toBe(401);
    expect(getConvosQueried).not.toHaveBeenCalled();
  });

  it('answers a failed lookup 500 with a stable code, never the error text', async () => {
    const getConvosQueried = jest.fn();
    const { call, logger } = setup(getConvosQueried);
    getConvosQueried.mockReset().mockRejectedValue(new Error('secret query text'));
    const res = await call('c-saved');
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ code: 'saved_lookup_failed' });
    expect(JSON.stringify(res.body)).not.toContain('secret');
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
