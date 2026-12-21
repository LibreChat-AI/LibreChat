import type { HostUpstreamTokenProviderResolver } from '../mcp';
import {
  createLazyOboUpstreamTokenProvider,
  selectMCPUpstreamTokenProvider,
} from '~/mcp/oauth/obo';
import { createTriggerExecutionContext } from '~/agents/authority/context';
import { createScheduleUpstreamTokenProviderResolver } from '../mcp';
import { asTurn } from '~/agents/chat/turn.helper';

const user = { id: 'owner', tenantId: 'tenant', role: 'USER' };
const body = {
  agent_id: 'enrolled-agent',
  agentTrigger: {
    version: 1,
    event: {
      id: 'occurrence',
      type: 'schedule.occurrence',
      occurredAt: 1_000,
      source: { type: 'schedule', id: 'schedule' },
    },
  },
};
const trusted = { user, body, ...asTurn({ triggered: true, scheduled: true }) };
const target = { mcpServer: 'reports', scopes: 'api://reports/.default' };

const mockLookup = () =>
  jest.fn<
    ReturnType<HostUpstreamTokenProviderResolver>,
    Parameters<HostUpstreamTokenProviderResolver>
  >();

it('does not let ordinary chat opt into scheduled credentials with matching body fields', () => {
  const lookup = mockLookup();
  const request = { user, body };
  expect(createScheduleUpstreamTokenProviderResolver(request, lookup)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});

it('binds renewable lookup to owner, tenant, schedule, root agent and exact resource target', async () => {
  const provider = jest.fn(async () => ({ access_token: 'fixture-token' }));
  const lookup = mockLookup().mockResolvedValue(provider);
  const signal = new AbortController().signal;
  const context = createTriggerExecutionContext(trusted);
  const resolve = createScheduleUpstreamTokenProviderResolver(trusted, lookup, signal, context);
  if (!resolve) throw new Error('Expected a trusted scheduled resolver');

  await expect(resolve({ target })).resolves.toBe(provider);
  await expect(resolve({ target: { ...target } })).resolves.toBe(provider);
  const differentScopes = { ...target, scopes: 'api://reports/read' };
  const differentServer = { ...target, mcpServer: 'sibling' };
  await expect(resolve({ target: differentScopes })).resolves.toBe(provider);
  await expect(resolve({ target: differentServer })).resolves.toBe(provider);

  expect(lookup.mock.calls).toEqual(
    [target, differentScopes, differentServer].map((resource) => [
      user,
      {
        signal,
        context: {
          scheduleId: 'schedule',
          ownerId: 'owner',
          tenantId: 'tenant',
          agentId: 'enrolled-agent',
          invocationMode: 'delegated',
        },
        target: resource,
      },
    ]),
  );
  // Readiness resolves only a provider. Its presence does not issue credentials.
  expect(provider).not.toHaveBeenCalled();
});

it('fails closed for missing renewable credentials without borrowing the interactive session', async () => {
  const lookup = mockLookup().mockResolvedValue(undefined);
  const resolve = createScheduleUpstreamTokenProviderResolver(trusted, lookup);
  if (!resolve) throw new Error('Expected a trusted scheduled resolver');
  const createSessionProvider = jest.fn(() => async () => ({ access_token: 'interactive-token' }));

  expect(
    selectMCPUpstreamTokenProvider({
      upstreamTokenProviderResolver: resolve,
      createSessionProvider,
    }),
  ).toBeUndefined();
  await expect(
    createLazyOboUpstreamTokenProvider(resolve, undefined, target)(),
  ).rejects.toMatchObject({
    reason: 'missing_upstream_provider',
  });
  expect(createSessionProvider).not.toHaveBeenCalled();
});
