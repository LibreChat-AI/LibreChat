import type { TInsightsAgent, TInsightsResponse } from 'librechat-data-provider';
import type { Response } from 'express';
import type { InsightsAccess } from './access';
import type { ServerRequest } from '~/types';
import {
  createInsightsHandler,
  createInsightsAccessHandler,
  createInsightsConversationsHandler,
} from './handlers';

jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn() },
}));

const agents: TInsightsAgent[] = [
  { id: 'agent-a', name: 'Alpha' },
  { id: 'agent-b', name: 'Beta' },
];
const detailAgentIds = agents.map((agent) => agent.id);
const agentAccess: InsightsAccess = { enabled: true, scopes: ['agents'], agents, detailAgentIds };
const adminAccess: InsightsAccess = {
  enabled: true,
  scopes: ['all', 'agents'],
  agents,
  detailAgentIds,
};
const withDetails = { insights: { showDetails: true } };
const insights = { agents } as TInsightsResponse;
const page = { conversations: [], page: 1, pageSize: 10, pages: 1, total: 0 };

const resolveAccess = jest.fn();

const createResponse = () => {
  const status = jest.fn();
  const json = jest.fn();
  status.mockReturnValue({ json });
  return {
    response: { status, json } as Partial<Response> as Response,
    status,
    json,
  };
};

const createRequest = (
  query: ServerRequest['query'] = {},
  interfaceConfig: Record<string, unknown> = {},
): ServerRequest =>
  ({
    query,
    config: { interfaceConfig },
    user: { id: 'user-id', role: 'USER', tenantId: 'tenant-a' },
  }) as unknown as ServerRequest;

const dashboard = () => {
  const getInsights = jest.fn().mockResolvedValue(insights);
  return { getInsights, handler: createInsightsHandler({ resolveAccess, getInsights }) };
};

const conversations = () => {
  const getInsightsConversations = jest.fn().mockResolvedValue(page);
  return {
    getInsightsConversations,
    handler: createInsightsConversationsHandler({ resolveAccess, getInsightsConversations }),
  };
};

describe('Insights handlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resolveAccess.mockResolvedValue(agentAccess);
  });

  it('returns the scopes the viewer may read', async () => {
    resolveAccess.mockResolvedValueOnce(adminAccess);
    const handler = createInsightsAccessHandler({ resolveAccess });
    const { response, json } = createResponse();

    await handler(createRequest(), response);

    expect(json).toHaveBeenCalledWith({ access: true, scopes: ['all', 'agents'] });
    expect(resolveAccess).toHaveBeenCalledWith(expect.anything(), { adminDefault: true });
  });

  it('hands interface.insights: false to the resolver as the administrator opt-out', async () => {
    const handler = createInsightsAccessHandler({ resolveAccess });

    await handler(createRequest({}, { insights: false }), createResponse().response);

    expect(resolveAccess).toHaveBeenCalledWith(expect.anything(), { adminDefault: false });
  });

  it('reads the opt-out and the ranking limit from the object form of interface.insights', async () => {
    const access = createInsightsAccessHandler({ resolveAccess });
    const { handler, getInsights } = dashboard();

    await access(createRequest({}, { insights: { enabled: false } }), createResponse().response);
    await handler(createRequest({}, { insights: { limit: 3 } }), createResponse().response);

    expect(resolveAccess).toHaveBeenNthCalledWith(1, expect.anything(), { adminDefault: false });
    expect(getInsights).toHaveBeenCalledWith(expect.objectContaining({ limit: 3 }));
  });

  it('answers an agents scope without agents with its empty numbers, not a refusal', async () => {
    resolveAccess.mockResolvedValue({ ...adminAccess, agents: [] });
    const { handler, getInsights } = dashboard();
    const { response, status } = createResponse();

    await handler(createRequest({ scope: 'agents' }), response);

    expect(status).not.toHaveBeenCalled();
    expect(getInsights).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'agents', agentIds: [] }),
    );
  });

  it('returns 403 from the access endpoint when no agent is accessible', async () => {
    resolveAccess.mockResolvedValueOnce({
      enabled: true,
      scopes: [],
      agents: [],
      detailAgentIds: [],
    });
    const handler = createInsightsAccessHandler({ resolveAccess });
    const { response, status } = createResponse();

    await handler(createRequest(), response);

    expect(status).toHaveBeenCalledWith(403);
  });

  it('returns 404 without loading data when Insights is off for the viewer', async () => {
    resolveAccess.mockResolvedValue({ enabled: false, scopes: [], agents: [], detailAgentIds: [] });
    const access = createInsightsAccessHandler({ resolveAccess });
    const { handler, getInsights } = dashboard();
    const first = createResponse();
    const second = createResponse();

    await access(createRequest(), first.response);
    await handler(createRequest(), second.response);

    expect(first.status).toHaveBeenCalledWith(404);
    expect(first.json).toHaveBeenCalledWith({ message: 'Not found' });
    expect(second.status).toHaveBeenCalledWith(404);
    expect(getInsights).not.toHaveBeenCalled();
  });

  it('loads every accessible agent for the authenticated tenant', async () => {
    const { handler, getInsights } = dashboard();
    const { response, json } = createResponse();

    await handler(createRequest({ tenantId: 'forged-tenant', range: '30d' }), response);

    expect(getInsights).toHaveBeenCalledWith({
      scope: 'agents',
      agents,
      agentIds: ['agent-a', 'agent-b'],
      details: false,
      commentLimit: 20,
      tenantId: 'tenant-a',
      range: '30d',
    });
    expect(json).toHaveBeenCalledWith(insights);
  });

  it('passes the configured comment limit to the data layer', async () => {
    const { handler, getInsights } = dashboard();

    await handler(createRequest({}, { insights: { commentLimit: 5 } }), createResponse().response);

    expect(getInsights).toHaveBeenCalledWith(expect.objectContaining({ commentLimit: 5 }));
  });

  it.each([
    ['only an agent with detail rights', ['agent-a'], true],
    ['that agent plus one without detail rights', ['agent-a', 'agent-b'], false],
    ['all agents (no selection)', [], false],
  ] as const)(
    'shows details only when every selected agent allows them: %s',
    async (_name, selected, expected) => {
      resolveAccess.mockResolvedValueOnce({ ...agentAccess, detailAgentIds: ['agent-a'] });
      const { handler, getInsights } = dashboard();

      await handler(
        createRequest(selected.length > 0 ? { agentIds: [...selected] } : {}, withDetails),
        createResponse().response,
      );

      expect(getInsights).toHaveBeenCalledWith(
        expect.objectContaining({
          details: expected,
          agentIds: selected.length > 0 ? [...selected] : ['agent-a', 'agent-b'],
        }),
      );
      expect(resolveAccess).toHaveBeenCalledTimes(1);
    },
  );

  it('hides details from everyone unless interface.insights.showDetails is on', async () => {
    resolveAccess.mockResolvedValue(adminAccess);
    const { handler, getInsights } = dashboard();

    await handler(createRequest({ scope: 'all' }), createResponse().response);
    await handler(createRequest({ scope: 'all' }, withDetails), createResponse().response);

    expect(getInsights).toHaveBeenNthCalledWith(1, expect.objectContaining({ details: false }));
    expect(getInsights).toHaveBeenNthCalledWith(2, expect.objectContaining({ details: true }));
  });

  it('returns only the agent choices until an administrator picks what to load', async () => {
    resolveAccess.mockResolvedValue(adminAccess);
    const { handler, getInsights } = dashboard();
    const { response, json } = createResponse();

    await handler(createRequest(), response);

    expect(json).toHaveBeenCalledWith({ selectionRequired: true, agents });
    expect(getInsights).not.toHaveBeenCalled();
  });

  it.each([
    { scope: 'all' },
    { scope: 'agents' },
    { scope: 'agents', agentIds: ['agent-a'] },
    { scope: 'all', agentIds: ['agent-a'] },
  ])('loads what an administrator picked: %p', async (query) => {
    resolveAccess.mockResolvedValue(adminAccess);
    const { handler, getInsights } = dashboard();

    await handler(createRequest(query), createResponse().response);

    expect(getInsights).toHaveBeenCalledWith(expect.objectContaining(query));
  });

  it('reports only on the agents an administrator picked without a scope', async () => {
    resolveAccess.mockResolvedValue(adminAccess);
    const { handler, getInsights } = dashboard();

    await handler(createRequest({ agentIds: ['agent-a'] }), createResponse().response);

    expect(getInsights).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'agents', agentIds: ['agent-a'] }),
    );
  });

  it('loads the whole deployment for an administrator when adminAutoSelectAllAgents is on', async () => {
    resolveAccess.mockResolvedValue(adminAccess);
    const { handler, getInsights } = dashboard();

    await handler(
      createRequest({}, { insights: { adminAutoSelectAllAgents: true } }),
      createResponse().response,
    );

    expect(getInsights).toHaveBeenCalledWith(expect.objectContaining({ scope: 'all' }));
  });

  it('refuses the whole deployment to a viewer without that scope', async () => {
    const { handler, getInsights } = dashboard();
    const { response, status } = createResponse();

    await handler(createRequest({ scope: 'all' }), response);

    expect(status).toHaveBeenCalledWith(403);
    expect(getInsights).not.toHaveBeenCalled();
  });

  it('sorts and deduplicates an authorized agent subset', async () => {
    const { handler, getInsights } = dashboard();

    await handler(
      createRequest({ agentIds: ['agent-b', 'agent-a', 'agent-b'] }),
      createResponse().response,
    );

    expect(getInsights).toHaveBeenCalledWith(
      expect.objectContaining({ agentIds: ['agent-a', 'agent-b'] }),
    );
  });

  it('returns 403 before loading data for an unauthorized agent', async () => {
    const { handler, getInsights } = dashboard();
    const { response, status } = createResponse();

    await handler(createRequest({ agentIds: ['agent-c'] }), response);

    expect(status).toHaveBeenCalledWith(403);
    expect(getInsights).not.toHaveBeenCalled();
  });

  it('passes custom dates and a valid timezone, and discards an invalid one', async () => {
    const { handler, getInsights } = dashboard();

    await handler(
      createRequest({
        range: 'custom',
        fromTimestamp: '2026-06-01T00:00:00.000Z',
        toTimestamp: '2026-06-10T00:00:00.000Z',
        timeZone: 'America/Los_Angeles',
      }),
      createResponse().response,
    );
    await handler(createRequest({ timeZone: 'Not/A-Timezone' }), createResponse().response);

    expect(getInsights).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        range: 'custom',
        fromTimestamp: '2026-06-01T00:00:00.000Z',
        toTimestamp: '2026-06-10T00:00:00.000Z',
        timeZone: 'America/Los_Angeles',
      }),
    );
    expect(getInsights).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ timeZone: undefined }),
    );
  });

  it('bounds paging and search on the conversations endpoint', async () => {
    const { handler, getInsightsConversations } = conversations();

    await handler(
      createRequest(
        { page: '3', pageSize: '500', search: `  ${'message'.repeat(40)}  ` },
        withDetails,
      ),
      createResponse().response,
    );
    await handler(
      createRequest({ page: '-1', pageSize: 'invalid', search: 'ab' }, withDetails),
      createResponse().response,
    );

    expect(getInsightsConversations).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        page: 3,
        pageSize: 50,
        search: 'message'.repeat(40).slice(0, 200),
        tenantId: 'tenant-a',
      }),
    );
    expect(getInsightsConversations).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ page: 1, pageSize: 10, search: undefined }),
    );
  });

  it('refuses the conversations endpoint without detail rights for every selected agent', async () => {
    resolveAccess.mockResolvedValue({ ...agentAccess, detailAgentIds: ['agent-a'] });
    const { handler, getInsightsConversations } = conversations();
    const { response, status } = createResponse();

    await handler(createRequest({}, withDetails), response);

    expect(status).toHaveBeenCalledWith(403);
    expect(getInsightsConversations).not.toHaveBeenCalled();
  });

  it.each([
    ['access check', () => createInsightsAccessHandler({ resolveAccess }), 'insights access'],
    ['dashboard', () => dashboard().handler, 'insights'],
    ['conversations', () => conversations().handler, 'insights conversations'],
  ] as const)('answers a failed %s with a generic message only', async (_name, create, what) => {
    resolveAccess.mockRejectedValueOnce(new Error('private detail'));
    const { response, status, json } = createResponse();

    await create()(createRequest(), response);

    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({ message: `Failed to load ${what}` });
  });
});
