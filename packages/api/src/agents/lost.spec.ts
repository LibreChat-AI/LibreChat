import { getTenantId } from '@librechat/data-schemas';
import type { GenerationJob } from '~/types/stream';
import type { LostRunDependencies } from './lost';
import { LOST_JOB_ERROR } from '~/stream/interfaces/IJobStore';
import { createLostRunHandler } from './lost';
import { stopGeneration } from './stop';

jest.mock('./stop', () => ({ stopGeneration: jest.fn() }));

const stop = jest.mocked(stopGeneration);
const ended = { streamId: 'chat', persistenceFailed: false };

function setup(metadata: Partial<GenerationJob['metadata']> = {}, user: object | null = {}) {
  const tenants: (string | undefined)[] = [];
  const seen = <T>(value: T) =>
    jest.fn(async (..._args: unknown[]) => {
      tenants.push(getTenantId());
      return value;
    });
  const deps = {
    jobs: { completeJob: seen(true), abortJob: jest.fn(), getJob: jest.fn() },
    stop: {},
    findUser: seen(user),
    getConfig: seen({ endpoints: { agents: { checkpointer: { ttl: 1 } } } }),
    failResponse: seen(undefined),
    tickets: { end: seen(undefined) },
  };
  const job = {
    streamId: 'chat',
    createdAt: 7,
    status: 'running',
    metadata: { userId: 'user', tenantId: 'tenant', providerExecutionId: 'provider', ...metadata },
  } as GenerationJob;
  const end = () => createLostRunHandler(deps as unknown as LostRunDependencies)(job);
  return { deps, end, job, tenants };
}

beforeEach(() => stop.mockReset().mockResolvedValue({ ok: true, value: ended }));

it('ends a chat as a Stop does, but as failed and in its own tenant', async () => {
  const { deps, end, job, tenants } = setup({ endpoint: 'agents' });
  await end();
  expect(stop).toHaveBeenCalledWith(
    expect.objectContaining({
      job,
      generationCreatedAt: 7,
      user: { id: 'user', tenantId: 'tenant' },
      agents: { checkpointer: { ttl: 1 } },
      failure: { notice: '{"type":"run_process_lost"}', error: LOST_JOB_ERROR },
    }),
    expect.objectContaining({ jobs: deps.jobs }),
  );
  expect(new Set(tenants)).toEqual(new Set(['tenant']));
  expect(deps.jobs.completeJob).not.toHaveBeenCalled();
});

it.each([
  ['an API run', { endpoint: 'chat.completions' }, {}],
  ['a chat whose owner is gone', { endpoint: 'agents' }, null],
])('only closes the job of %s', async (_name, metadata, user) => {
  const { deps, end } = setup(metadata, user);
  await end();
  expect(deps.jobs.completeJob).toHaveBeenCalledWith('chat', LOST_JOB_ERROR, 7, {
    expectedProviderExecutionId: 'provider',
  });
  expect(stop).not.toHaveBeenCalled();
  expect(deps.tickets.end).not.toHaveBeenCalled();
});

it('ends the ticket of an API run that was handed over', async () => {
  const { deps, end } = setup({ endpoint: 'responses', runTicketId: 'ticket-1' });
  await end();
  expect(deps.tickets.end).toHaveBeenCalledWith('ticket-1');
});

it('leaves the end of a stored response to the response', async () => {
  const { deps, end } = setup({ endpoint: 'responses', terminalPersistenceOwner: 'external' });
  await end();
  expect(deps.failResponse).toHaveBeenCalledWith({ userId: 'user', tenantId: 'tenant' }, 'chat');
  expect(deps.jobs.completeJob).not.toHaveBeenCalled();
});

it('reports a partial answer that was not saved', async () => {
  stop.mockResolvedValue({ ok: true, value: { ...ended, persistenceFailed: true } });
  await expect(setup({ endpoint: 'agents' }).end()).rejects.toThrow('could not be saved');
});
