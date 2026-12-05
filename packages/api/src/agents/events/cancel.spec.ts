import type { AgentEventItemDelivery, TriggerRunStopping } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { StopGenerationResult } from '~/agents/stop';
import type { Occurrence } from './occurrence';
import type { CancelDeps } from './cancel';
import type { Source } from './provider';
import { STOPPED_REPLY } from './reply';
import { createCancel } from './cancel';

const SESSION = '8c2f7d7e-1a4b-4d6f-9c33-5e1b0a7f4d90';
const ITEM = `linear:session:${SESSION}`;
const connection = { id: 'conn_1', provider: 'linear', installation: 'ws_1' } as Connection;
const stop: Occurrence = {
  type: 'linear.agent_session.prompted',
  item: { provider: 'linear', kind: 'session', id: SESSION },
  stop: true,
  occurredAt: 1_700_000_000_000,
};
const OK: StopGenerationResult = {
  ok: true,
  value: { streamId: 'convo_1', persistenceFailed: false },
};

const run = (overrides: Partial<TriggerRunStopping> = {}): TriggerRunStopping => ({
  ref: {
    subject: { kind: 'subscription', id: 'sub_1' },
    delivery: { key: 'd1', event: { occurredAt: 1 } },
  },
  owner: 'user_1',
  tenantId: 'tenant_a',
  conversationId: 'convo_1',
  jobCreatedAt: new Date(1_000),
  ...overrides,
});

function setup(
  running: TriggerRunStopping[],
  result: StopGenerationResult,
  answered = false,
  queued: AgentEventItemDelivery[] = [],
) {
  const post = jest.fn(async () => ({ ok: true as const }));
  const source = { admit: () => null, reply: { post } } as unknown as Source;
  const { subject, delivery } = run().ref;
  const job = {
    createdAt: 1_000,
    metadata: {
      userId: 'user_1',
      tenantId: 'tenant_a',
      trigger: { subject, delivery: { ...delivery } },
    },
  };
  const stopGeneration = jest.fn(async () => result);
  const deps: CancelDeps = {
    runs: {
      requestStop: jest.fn(async () => ({ running, answered })),
      skip: jest.fn(async () => ({ firedAt: new Date(), revision: 2 })) as never,
      settled: jest.fn(async () => undefined),
    },
    queued: jest.fn(async () => queued),
    jobs: { getJob: jest.fn(async (id: string) => (id === 'convo_1' ? job : undefined)) } as never,
    stop: {} as never,
    getAppConfig: async () =>
      ({ endpoints: { agents: { toolApproval: { enabled: true } } } }) as never,
    stopGeneration,
  };
  return { cancel: createCancel(deps), deps, post, stopGeneration, job, source };
}

describe('stopping an item a person asked to stop', () => {
  it("stops its running turn as the run's owner, at the run's generation, and leaves the answer to the run's end", async () => {
    const { cancel, deps, post, stopGeneration, job, source } = setup([run()], OK);
    await expect(cancel(connection, stop, source)).resolves.toEqual({
      withdrawn: 0,
      stopped: 1,
      over: 0,
      failed: 0,
    });
    expect(deps.runs.requestStop).toHaveBeenCalledWith(ITEM);
    expect(stopGeneration).toHaveBeenCalledWith(
      {
        streamId: 'convo_1',
        job,
        user: { id: 'user_1', tenantId: 'tenant_a' },
        generationCreatedAt: 1_000,
        agents: { toolApproval: { enabled: true } },
      },
      expect.objectContaining({ jobs: deps.jobs }),
    );
    // The run's own end says it stopped, once; nothing is posted here.
    expect(post).not.toHaveBeenCalled();
  });

  it('does not stop a newer delivery for the same conversation when the run has no epoch', async () => {
    const previous = run({ jobCreatedAt: undefined });
    const { cancel, job, source, stopGeneration } = setup([previous], OK);
    job.metadata.trigger.delivery.key = 'd2';
    await expect(cancel(connection, stop, source)).resolves.toMatchObject({ over: 1, stopped: 0 });
    expect(stopGeneration).not.toHaveBeenCalled();
  });

  it('stops an unstamped run only when its stored subscription delivery matches', async () => {
    const { cancel, job, source, stopGeneration } = setup([run({ jobCreatedAt: undefined })], OK);
    await expect(cancel(connection, stop, source)).resolves.toMatchObject({ stopped: 1 });
    expect(stopGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ generationCreatedAt: job.createdAt }),
      expect.anything(),
    );
  });

  it('tells an item with nothing running that it stopped, named by the stop', async () => {
    const { cancel, post, stopGeneration, source } = setup([], OK);
    await expect(cancel(connection, stop, source)).resolves.toEqual({
      withdrawn: 0,
      stopped: 0,
      over: 0,
      failed: 0,
    });
    expect(stopGeneration).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith(
      'ws_1',
      { item: ITEM },
      STOPPED_REPLY,
      `${ITEM}@stop:${stop.occurredAt}`,
      'answer',
    );
  });

  it('puts a delivery from before the stop that has not begun on record as stopped, before flagging the runs', async () => {
    const queued: AgentEventItemDelivery = {
      deliveryKey: 'queued_1',
      subscription: 'sub_1',
      occurredAt: stop.occurredAt - 1,
      user: 'user_1',
      tenantId: 'tenant_a',
      revision: 2,
    };
    // The session's last turn already answered it; the prompt still queued is what is stopped.
    const { cancel, deps, post, source } = setup([], OK, true, [queued]);
    await expect(cancel(connection, stop, source)).resolves.toMatchObject({ withdrawn: 1 });
    expect(deps.queued).toHaveBeenCalledWith(ITEM, stop.occurredAt);
    const ref = {
      subject: { kind: 'subscription', id: 'sub_1' },
      delivery: { key: 'queued_1', event: { occurredAt: queued.occurredAt } },
    };
    expect(deps.runs.skip).toHaveBeenCalledWith(ref, {
      user: 'user_1',
      tenantId: 'tenant_a',
      configRevision: 2,
      status: 'refused',
      error: 'stopped',
    });
    expect(deps.runs.settled).toHaveBeenCalledWith(ref);
    // Withdrawn first: a run that began since is either flagged or finds the row and never starts.
    expect((deps.runs.skip as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (deps.runs.requestStop as jest.Mock).mock.invocationCallOrder[0],
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      'ws_1',
      { item: ITEM },
      STOPPED_REPLY,
      `${ITEM}@stop:${stop.occurredAt}`,
      'answer',
    );
  });

  it('counts no withdrawal for a delivery whose run is already on record, and still stops the run', async () => {
    const queued: AgentEventItemDelivery = {
      deliveryKey: 'd1',
      subscription: 'sub_1',
      occurredAt: 1,
      user: 'user_1',
    };
    const { cancel, deps, post, source } = setup([run()], OK, false, [queued]);
    (deps.runs.skip as jest.Mock).mockResolvedValueOnce(null);
    await expect(cancel(connection, stop, source)).resolves.toMatchObject({
      withdrawn: 0,
      stopped: 1,
    });
    expect(deps.runs.settled).not.toHaveBeenCalled();
    // The running run's own end answers it.
    expect(post).not.toHaveBeenCalled();
  });

  it('posts nothing for an item whose run already answered it', async () => {
    const { cancel, post, source } = setup([], OK, true);
    await cancel(connection, stop, source);
    expect(post).not.toHaveBeenCalled();
  });

  it('counts a turn already over, or whose generation is gone, and one it could not stop, without throwing', async () => {
    const settled = setup([run()], { ok: false, error: { code: 'already_settled' } });
    await expect(settled.cancel(connection, stop, settled.source)).resolves.toMatchObject({
      over: 1,
    });
    const gone = setup([run({ conversationId: 'convo_gone' })], OK);
    await expect(gone.cancel(connection, stop, gone.source)).resolves.toMatchObject({ over: 1 });
    expect(gone.stopGeneration).not.toHaveBeenCalled();
    const refused = setup([run()], { ok: false, error: { code: 'run_still_active' } });
    await expect(refused.cancel(connection, stop, refused.source)).resolves.toMatchObject({
      failed: 1,
    });
    const thrown = setup([run()], OK);
    thrown.stopGeneration.mockRejectedValueOnce(new Error('down'));
    await expect(thrown.cancel(connection, stop, thrown.source)).resolves.toMatchObject({
      failed: 1,
    });
    // Its own end still says it stopped: the flag is on the run, not on this call.
    expect(refused.post).not.toHaveBeenCalled();
  });
});
