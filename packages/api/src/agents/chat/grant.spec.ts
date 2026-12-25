import type { AgentKeyMCPIdentity, ScheduledMCPIdentity } from 'librechat-data-provider';
import type { Resolved } from '~/agents/authority/subject';
import type { GrantDeps, GrantRun } from './grant';
import { createTriggerExecutionContext } from '~/agents/authority/context';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { createMCPRequestContext } from '~/mcp/request';
import { runUnderGrant } from './grant';
import { asTurn } from './turn.helper';

const user = { id: 'owner', tenantId: 'tenant' };
const identity: ScheduledMCPIdentity = {
  scheduleId: 'schedule',
  ownerId: 'owner',
  tenantId: 'tenant',
  agentId: 'root-agent',
  invocationMode: 'delegated',
};

/** A request the trigger host makes for an event of `source`. */
function delivery(source: { type: string; id: string }, scheduled = false): GrantRun {
  const req = {
    user,
    ...asTurn({ triggered: true, scheduled }),
    body: {
      agent_id: 'root-agent',
      clientRequestId: 'trigger_abc',
      agentTrigger: {
        version: 1,
        event: {
          id: 'event-1',
          type: scheduled ? 'schedule.occurrence' : 'review.submitted',
          occurredAt: 0,
          source,
        },
      },
    },
  };
  return { req, executionContext: createTriggerExecutionContext(req) };
}

const occurrence = () => delivery({ type: 'schedule', id: 'schedule' }, true);

/** What the host binds, over grants that record the order in which they are asked. */
function host() {
  const order: string[] = [];
  const execution = (name: string) => ({
    resolve: jest.fn(async () => undefined),
    attach: jest.fn(async () => {
      order.push(`${name}:attach`);
      return true;
    }),
  });
  const schedule = {
    resolve: jest.fn(
      async (): Promise<Resolved<ScheduledMCPIdentity> | undefined> => ({
        identity,
        context: createMCPRequestContext(),
        stage: 'invoke',
      }),
    ),
    restore: jest.fn(async () => undefined),
    execution: execution('schedule'),
  };
  const key = {
    resolve: jest.fn(async (): Promise<Resolved<AgentKeyMCPIdentity> | undefined> => undefined),
    execution: execution('key'),
  };
  const deps = {
    hosts: {
      schedule: jest.fn(() => schedule),
      key: jest.fn(() => key),
      subscription: jest.fn(() => {
        throw new Error('No test here runs under a subscription');
      }),
    },
    getJobStore: jest.fn(() => {
      throw new Error('Only a completion turn keeps its schedule');
    }),
    bearerHost: {
      bind: jest.fn((bound: ScheduledMCPIdentity) => {
        order.push('sign-in');
        return { identity: bound, resolve: jest.fn(), reject: jest.fn() };
      }),
    },
    resolveTokenProvider: jest.fn(),
    recordFailure: jest.fn(async () => true),
    registerSettlement: jest.fn(),
  } satisfies GrantDeps;
  const setup = jest.fn(async () => {
    order.push('setup');
    return 'client';
  });
  return { deps, order, schedule, key, setup };
}

it('sets an ordinary chat up in the same tick, and builds no grant for it', async () => {
  const { deps, setup } = host();
  const started = runUnderGrant({ req: { user, body: {} } }, deps, setup);

  expect(setup).toHaveBeenCalledWith(undefined);
  await expect(started).resolves.toBe('client');
  for (const build of Object.values(deps.hosts)) expect(build).not.toHaveBeenCalled();
  expect(deps.bearerHost.bind).not.toHaveBeenCalled();
});

it("binds a schedule's sign-in inside its grant, before the run is set up", async () => {
  const { deps, order, setup } = host();

  await expect(runUnderGrant(occurrence(), deps, setup)).resolves.toBe('client');
  expect(order).toEqual(['schedule:attach', 'sign-in', 'setup']);
  expect(deps.hosts.key).not.toHaveBeenCalled();
  // The credential lookup reaches setup, which asks for a token only once a tool needs one.
  expect(setup).toHaveBeenCalledWith(expect.any(Function));
  expect(deps.resolveTokenProvider).not.toHaveBeenCalled();
});

it('stops a run whose grant is refused before its sign-in and its setup', async () => {
  const { deps, schedule, key, setup } = host();
  const refusal = new RunGrantPolicyError('consent_revoked', '');
  schedule.resolve.mockRejectedValueOnce(refusal);
  await expect(runUnderGrant(occurrence(), deps, setup)).rejects.toBe(refusal);

  key.resolve.mockRejectedValueOnce(refusal);
  const posted = delivery({ type: 'remote_api_key', id: 'key-1' });
  await expect(runUnderGrant(posted, deps, setup)).rejects.toBe(refusal);

  expect(deps.bearerHost.bind).not.toHaveBeenCalled();
  expect(setup).not.toHaveBeenCalled();
});

it('stops a run whose sign-in is refused before its setup', async () => {
  const { deps, setup } = host();
  deps.bearerHost.bind.mockImplementationOnce(() => {
    throw new Error('sign-in service down');
  });

  await expect(runUnderGrant(occurrence(), deps, setup)).rejects.toMatchObject({
    failure: { reason: 'dependency_unavailable' },
  });
  expect(setup).not.toHaveBeenCalled();
});
