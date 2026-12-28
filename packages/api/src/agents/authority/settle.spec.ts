import type { SubjectAdapter } from './subject';
import { classifyTurnFailure, createRunSettler, settleStoppedTurn } from './settle';
import { AgentNotFoundError } from '~/agents/errors';
import { asTurn } from '~/agents/chat/turn.helper';

type Adapter = Pick<SubjectAdapter, 'claims' | 'settle'>;

const OWNER = 'owner-1';

function trigger(source: Record<string, unknown>) {
  return {
    user: { id: OWNER },
    ...asTurn({ triggered: true }),
    body: {
      agent_id: 'agent_1',
      clientRequestId: 'delivery-1',
      agentTrigger: {
        version: 1,
        event: { id: 'event-1', type: 'github.check_suite.completed', occurredAt: 1, source },
      },
    },
  } as unknown as Parameters<ReturnType<typeof createRunSettler>>[0];
}

const subscription = trigger({ type: 'subscription', id: 'sub_1' });

function adapter(kind: string, answer = true): Adapter & { settle: jest.Mock } {
  return {
    claims: ({ executionContext }) =>
      executionContext?.source?.type === 'trigger' &&
      executionContext.source.subject?.kind === kind,
    settle: jest.fn(async () => answer),
  };
}

describe('createRunSettler', () => {
  it("hands a subscription run's outcome to the subject that claims it, with the run's context", async () => {
    const mine = adapter('subscription', false);
    const other = adapter('key');
    const settle = createRunSettler([other, mine]);
    await expect(settle(subscription, { status: 'error', error: 'failed' })).resolves.toBe(false);
    expect(other.settle).not.toHaveBeenCalled();
    expect(mine.settle).toHaveBeenCalledWith({
      status: 'error',
      error: 'failed',
      request: subscription,
      executionContext: expect.objectContaining({
        principal: { userId: OWNER },
        source: expect.objectContaining({
          subject: { kind: 'subscription', id: 'sub_1' },
          delivery: expect.objectContaining({ key: 'delivery-1' }),
        }),
      }),
    });
  });

  it('answers false, never throwing, when the subject cannot record the run', async () => {
    const mine = adapter('subscription');
    mine.settle.mockRejectedValue(new Error('store down'));
    await expect(createRunSettler([mine])(subscription, { status: 'success' })).resolves.toBe(
      false,
    );
  });

  it('settles nothing for a request no trigger made', async () => {
    const mine = adapter('subscription');
    const req = { ...subscription, ...asTurn({ triggered: false }, subscription) };
    await expect(createRunSettler([mine])(req, { status: 'success' })).resolves.toBe(true);
    expect(mine.settle).not.toHaveBeenCalled();
  });

  it('answers true when no subject records the run', async () => {
    const key = trigger({ type: 'remote_api_key', id: 'key_1' });
    const mine = adapter('subscription');
    await expect(createRunSettler([mine])(key, { status: 'success' })).resolves.toBe(true);
    expect(mine.settle).not.toHaveBeenCalled();
  });

  it('passes over a subject that claims the run but records none', async () => {
    const silent: Adapter = { claims: () => true };
    const mine = adapter('subscription');
    await expect(
      createRunSettler([silent, mine])(subscription, { status: 'success' }),
    ).resolves.toBe(true);
    expect(mine.settle).toHaveBeenCalled();
  });
});

describe('settleStoppedTurn', () => {
  const stopped = async () => ({ createdAt: 1000, status: 'aborted' });

  it('settles a generation its Stop ended as stopped, for that generation', async () => {
    const settle = jest.fn(async () => true);
    const turn = { aborted: true, current: stopped, conversationId: 'convo-1', jobCreatedAt: 1000 };
    await expect(settleStoppedTurn(settle, subscription, turn)).resolves.toBe(true);
    expect(settle).toHaveBeenCalledWith(subscription, {
      status: 'interrupted',
      error: 'Scheduled run was stopped',
      conversationId: 'convo-1',
      jobCreatedAt: 1000,
    });
  });

  it.each([
    [
      'a newer generation holds the conversation',
      async () => ({ createdAt: 2000, status: 'running' }),
    ],
    ['the job is gone', async () => undefined],
    ['its own job did not end aborted', async () => ({ createdAt: 1000, status: 'complete' })],
  ])('leaves an aborted turn alone when %s', async (_name, current) => {
    const settle = jest.fn(async () => true);
    const turn = { aborted: true, current, jobCreatedAt: 1000 };
    await expect(settleStoppedTurn(settle, subscription, turn)).resolves.toBe(true);
    expect(settle).not.toHaveBeenCalled();
  });

  it('reads nothing for a turn whose signal never fired', async () => {
    const settle = jest.fn(async () => true);
    const current = jest.fn(stopped);
    await settleStoppedTurn(settle, subscription, { aborted: false, current, jobCreatedAt: 1000 });
    expect(current).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it('answers false, without throwing, when the job cannot be read', async () => {
    const settle = jest.fn(async () => true);
    const current = async () => {
      throw new Error('store down');
    };
    const turn = { aborted: true, current, jobCreatedAt: 1000 };
    await expect(settleStoppedTurn(settle, subscription, turn)).resolves.toBe(false);
    expect(settle).not.toHaveBeenCalled();
  });

  it("records a stopped subscription run through the subject's own settle", async () => {
    const mine = adapter('subscription');
    const settle = createRunSettler([mine]);
    await settleStoppedTurn(settle, subscription, {
      aborted: true,
      current: stopped,
      jobCreatedAt: 1000,
    });
    expect(mine.settle).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'interrupted', error: 'Scheduled run was stopped' }),
    );
  });
});

describe('classifyTurnFailure', () => {
  const balance = new Error(JSON.stringify({ type: 'token_balance', balance: 0, tokenCost: 12 }));

  it('settles a balance refusal as skipped for the balance', () => {
    expect(classifyTurnFailure(balance)).toEqual({ status: 'skipped_balance' });
  });

  it('settles any other failure as an error with its message', () => {
    expect(classifyTurnFailure(new Error('provider exploded'))).toEqual({
      status: 'error',
      error: 'provider exploded',
    });
    const networkFailure = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
      code: 'ECONNREFUSED',
    });
    expect(classifyTurnFailure(networkFailure)).toEqual({
      status: 'error',
      error: 'connect ECONNREFUSED 10.0.0.1:443',
    });
    expect(classifyTurnFailure({})).toEqual({ status: 'error', error: 'Generation failed' });
  });

  it('says of a run that found its agent gone what a refused one says', () => {
    expect(classifyTurnFailure(new AgentNotFoundError())).toEqual({
      status: 'error',
      error: 'no_access',
    });
  });

  it('keeps keys off the run record', () => {
    const failed = new Error('401 {"api-key":"MADEUPVALUE0000"} was rejected');
    for (const aborted of [false, true]) {
      expect(classifyTurnFailure(failed, aborted).error).toBe(
        '401 {"api-key":"[REDACTED]"} was rejected',
      );
    }
  });

  it('settles a stopped turn, or one whose schedule ended, as interrupted', () => {
    expect(classifyTurnFailure(balance, true)).toEqual({
      status: 'interrupted',
      error: balance.message,
    });
    const ended = Object.assign(new Error('schedule ended'), { code: 'SCHEDULE_NO_LONGER_ACTIVE' });
    expect(classifyTurnFailure(ended)).toEqual({ status: 'interrupted', error: 'schedule ended' });
  });
});
