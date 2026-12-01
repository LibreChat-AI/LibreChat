import type { TriggerRunStopping } from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { StopGenerationResult } from '~/agents/stop';
import type { Occurrence } from './occurrence';
import type { CancelDeps } from './cancel';
import type { Source } from './provider';
import { STOPPED_REPLY, createCancel } from './cancel';

const SESSION = '8c2f7d7e-1a4b-4d6f-9c33-5e1b0a7f4d90';
const ITEM = `linear:session:${SESSION}`;
const connection = { id: 'conn_1', provider: 'linear', installation: 'ws_1' } as Connection;
const stop: Occurrence = {
  type: 'linear.agent_session.prompted',
  item: { provider: 'linear', kind: 'session', id: SESSION },
  stop: true,
  occurredAt: 1_700_000_000_000,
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

function setup(running: TriggerRunStopping[], result: StopGenerationResult) {
  const post = jest.fn(async () => ({ ok: true as const }));
  const source = { admit: () => null, reply: { post } } as unknown as Source;
  const job = { createdAt: 1_000, metadata: { userId: 'user_1', tenantId: 'tenant_a' } };
  const stopGeneration = jest.fn(async () => result);
  const deps: CancelDeps = {
    runs: { stopping: jest.fn(async () => running), stopped: jest.fn(async () => undefined) },
    jobs: { getJob: jest.fn(async (id: string) => (id === 'convo_1' ? job : undefined)) } as never,
    stop: {} as never,
    getAppConfig: async () =>
      ({ endpoints: { agents: { toolApproval: { enabled: true } } } }) as never,
    stopGeneration,
  };
  return { cancel: createCancel(deps), deps, post, stopGeneration, job, source };
}

describe('stopping an item a person asked to stop', () => {
  it("stops its running turn as the run's owner, at the generation the run holds, then says so", async () => {
    const ok: StopGenerationResult = {
      ok: true,
      value: { streamId: 'convo_1', persistenceFailed: false },
    };
    const { cancel, deps, post, stopGeneration, job, source } = setup([run()], ok);
    await expect(cancel(connection, stop, source)).resolves.toEqual({
      stopped: 1,
      over: 0,
      failed: 0,
    });
    expect(deps.runs.stopping).toHaveBeenCalledWith(ITEM);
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
    // The stop is confirmed only once the generation is over.
    expect(deps.runs.stopped).toHaveBeenCalledWith(run().ref, 'stopped');
    expect(post).toHaveBeenCalledWith(
      'ws_1',
      { item: ITEM },
      STOPPED_REPLY,
      `${ITEM}@stop:${stop.occurredAt}`,
      'answer',
    );
  });

  it('stops nothing when no turn is running, and still tells the item it stopped', async () => {
    const { cancel, post, stopGeneration, source } = setup([], {
      ok: false,
      error: { code: 'job_not_found' },
    });
    await expect(cancel(connection, stop, source)).resolves.toEqual({
      stopped: 0,
      over: 0,
      failed: 0,
    });
    expect(stopGeneration).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('counts a turn that already ended, or whose generation is gone, as over', async () => {
    const settled = setup([run()], { ok: false, error: { code: 'already_settled' } });
    await expect(settled.cancel(connection, stop, settled.source)).resolves.toEqual({
      stopped: 0,
      over: 1,
      failed: 0,
    });
    const gone = setup([run({ conversationId: 'convo_gone' })], {
      ok: true,
      value: { streamId: 'x', persistenceFailed: false },
    });
    await expect(gone.cancel(connection, stop, gone.source)).resolves.toEqual({
      stopped: 0,
      over: 1,
      failed: 0,
    });
    expect(gone.stopGeneration).not.toHaveBeenCalled();
  });

  it('hands a run it could not stop back, says nothing stopped, and never throws', async () => {
    const refused = setup([run()], { ok: false, error: { code: 'run_still_active' } });
    await expect(refused.cancel(connection, stop, refused.source)).resolves.toEqual({
      stopped: 0,
      over: 0,
      failed: 1,
    });
    // Released, so its own end answers the item and a later stop can try again.
    expect(refused.deps.runs.stopped).toHaveBeenCalledWith(run().ref, 'released');
    expect(refused.post).not.toHaveBeenCalled();
    const thrown = setup([run()], { ok: true, value: { streamId: 'x', persistenceFailed: false } });
    thrown.stopGeneration.mockRejectedValueOnce(new Error('down'));
    await expect(thrown.cancel(connection, stop, thrown.source)).resolves.toMatchObject({
      failed: 1,
    });
    expect(thrown.deps.runs.stopped).toHaveBeenCalledWith(run().ref, 'released');
  });
});
