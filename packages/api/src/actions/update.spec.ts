jest.mock(
  'librechat-data-provider',
  () => ({
    ...jest.requireActual('librechat-data-provider'),
    actionDelimiter: '_action_',
    actionDomainSeparator: '---',
    Constants: {
      ENCODED_DOMAIN_LENGTH: 64,
    },
    AuthTypeEnum: {
      ServiceHttp: 'service_http',
      OAuth: 'oauth',
      None: 'none',
    },
    AuthorizationTypeEnum: {
      Bearer: 'bearer',
    },
    validateAndParseOpenAPISpec: (specString: string) => {
      const spec = JSON.parse(specString) as { servers?: Array<{ url?: string }> };
      return {
        status: true,
        message: 'OpenAPI spec is valid.',
        spec,
        serverUrl: spec.servers?.[0]?.url,
      };
    },
  }),
  { virtual: true },
);

import { AuthTypeEnum, AuthorizationTypeEnum } from 'librechat-data-provider';
import type { ActionMetadata } from 'librechat-data-provider';
import {
  buildActionOAuthTokenDeleteQueries,
  deleteActionForRequest,
  legacyActionDomainEncode,
  listEditableAttachedActions,
  planAgentActionUpdate,
  getAgentActionWriteStatus,
  planActionSave,
  removeAgentActionRef,
} from './update';

const specFor = (serverUrl: string, operationIds: string | string[] = 'echoMessage'): string => {
  const ops = Array.isArray(operationIds) ? operationIds : [operationIds];
  const paths: Record<
    string,
    { get: { operationId: string; responses: Record<number, { description: string }> } }
  > = {};
  for (const op of ops) {
    paths[`/${op}`] = {
      get: {
        operationId: op,
        responses: { 200: { description: 'OK' } },
      },
    };
  }
  return JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Action API', version: '1.0.0' },
    servers: [{ url: serverUrl }],
    paths,
  });
};

const toolFor = (name: string) => ({
  function: {
    name,
  },
});

describe('getAgentActionWriteStatus', () => {
  it('maps revision conflicts to 409', () => {
    expect(getAgentActionWriteStatus({ statusCode: 409 })).toBe(409);
  });
  it.each([undefined, null, new Error('database failure'), { statusCode: 403 }])(
    'maps unexpected failures to a generic 500',
    (error) => expect(getAgentActionWriteStatus(error)).toBe(500),
  );
});

const storedServiceMetadata: ActionMetadata = {
  domain: 'https://api.example.com',
  raw_spec: specFor('https://api.example.com/v1'),
  api_key: 'encrypted-owner-key',
  auth: {
    type: AuthTypeEnum.ServiceHttp,
    authorization_type: AuthorizationTypeEnum.Bearer,
  },
};

describe('planAgentActionUpdate', () => {
  it('requires refreshed credentials when an existing target changes without new credentials', () => {
    const result = planAgentActionUpdate({
      agentActions: ['api---example---com_action_action-1'],
      agentTools: ['echoMessage_action_api---example---com'],
      incomingFunctions: [toolFor('echoMessage')],
      incomingMetadata: {
        domain: 'https://other.example.com',
        raw_spec: specFor('https://other.example.com/v1'),
      },
      actionId: 'action-1',
      requestedActionId: 'action-1',
      encodedDomain: 'other---example---com',
      legacyDomain: legacyActionDomainEncode('https://other.example.com'),
      previousLegacyDomain: legacyActionDomainEncode('https://api.example.com'),
      storedAction: {
        metadata: storedServiceMetadata,
      },
    });

    expect(result.requiresCredentialRefresh).toBe(true);
    expect(result.targetChanged).toBe(true);
    expect(result.deleteOAuthTokens).toBe(true);
    expect(result.metadata.api_key).toBeUndefined();
  });

  it('plans a stable-id target update while preserving unrelated same-domain tools', () => {
    const result = planAgentActionUpdate({
      agentActions: ['api---example---com_action_action-1', 'api---example---com_action_action-2'],
      agentTools: [
        'echoMessage_action_api---example---com',
        'listItems_action_api---example---com',
      ],
      incomingFunctions: [toolFor('echoMessage')],
      incomingMetadata: {
        domain: 'https://other.example.com',
        raw_spec: specFor('https://other.example.com/v1'),
        api_key: 'encrypted-new-key',
        auth: {
          type: AuthTypeEnum.ServiceHttp,
          authorization_type: AuthorizationTypeEnum.Bearer,
        },
      },
      actionId: 'action-1',
      requestedActionId: 'action-1',
      encodedDomain: 'other---example---com',
      legacyDomain: legacyActionDomainEncode('https://other.example.com'),
      previousLegacyDomain: legacyActionDomainEncode('https://api.example.com'),
      storedAction: {
        metadata: storedServiceMetadata,
      },
    });

    expect(result.requiresCredentialRefresh).toBe(false);
    expect(result.actionId).toBe('action-1');
    expect(result.deleteOAuthTokens).toBe(true);
    expect(result.actions).toEqual([
      'api---example---com_action_action-2',
      'other---example---com_action_action-1',
    ]);
    expect(result.tools).toEqual([
      'listItems_action_api---example---com',
      'echoMessage_action_other---example---com',
    ]);
  });

  it('keeps a shared same-domain operation when updating one sibling off that operation', () => {
    const result = planAgentActionUpdate({
      agentActions: ['api---example---com_action_action-1', 'api---example---com_action_action-2'],
      agentTools: [
        'getWeather_action_api---example---com',
        'getStatus_action_api---example---com',
        'getForecast_action_api---example---com',
      ],
      incomingFunctions: [toolFor('getWeather')],
      incomingMetadata: {
        domain: 'https://api.example.com',
        raw_spec: specFor('https://api.example.com/v1', ['getWeather']),
      },
      actionId: 'action-1',
      requestedActionId: 'action-1',
      encodedDomain: 'api---example---com',
      storedAction: {
        metadata: {
          domain: 'https://api.example.com',
          raw_spec: specFor('https://api.example.com/v1', ['getWeather', 'getStatus']),
        },
      },
      siblingActions: [
        {
          action_id: 'action-2',
          metadata: {
            domain: 'https://api.example.com',
            raw_spec: specFor('https://api.example.com/v1', ['getForecast', 'getStatus']),
          },
        },
      ],
    });

    expect(result.tools).toEqual([
      'getStatus_action_api---example---com',
      'getForecast_action_api---example---com',
      'getWeather_action_api---example---com',
    ]);
  });
});

describe('buildActionOAuthTokenDeleteQueries', () => {
  it('builds escaped access and refresh token identifier queries', () => {
    const [accessQuery, refreshQuery] = buildActionOAuthTokenDeleteQueries('action.1');

    expect(accessQuery).toEqual({
      type: 'oauth',
      identifier: expect.any(RegExp),
    });
    expect(refreshQuery).toEqual({
      type: 'oauth_refresh',
      identifier: expect.any(RegExp),
    });
    expect(accessQuery.identifier.test('user-1:action.1')).toBe(true);
    expect(accessQuery.identifier.test('user-1:actionx1')).toBe(false);
    expect(refreshQuery.identifier.test('user-1:action.1:refresh')).toBe(true);
  });
});

describe('planActionSave', () => {
  const plan = (
    storedAction?: { agent_id: string; metadata?: ActionMetadata },
    refs: string[] = [],
  ) =>
    planActionSave({
      agentId: 'agent',
      requestedActionId: 'old',
      storedAction,
      agentActions: refs,
      agentTools: [],
      incomingFunctions: [toolFor('echoMessage')],
      incomingMetadata: { domain: 'https://api.example.com' },
      encodedDomain: 'api',
      createId: () => 'fresh',
    });

  it('keeps an ID only while its action is stored on this agent', () => {
    expect(plan({ agent_id: 'agent' }, ['api_action_old'])).toMatchObject({
      ok: true,
      value: { actionId: 'old', isNew: false },
    });
  });

  it.each([undefined, { agent_id: 'other' }, { agent_id: 'agent' }])(
    'replaces an unowned or unreferenced identifier',
    (stored) => {
      expect(plan(stored)).toMatchObject({ ok: true, value: { actionId: 'fresh', isNew: true } });
    },
  );
});

describe('removeAgentActionRef', () => {
  it('removes only the matching action, not an identifier containing it', () => {
    expect(
      removeAgentActionRef(['api_action_target', 'api_action_target-other'], 'target'),
    ).toEqual({ actions: ['api_action_target-other'], domain: 'api' });
  });
});

describe('deleteActionForRequest', () => {
  it('preserves sibling action tools on the same domain, including shared operations, and removes them when the last action is deleted', async () => {
    const domain = 'api---example---com';
    const stored = [
      {
        action_id: 'action-1',
        metadata: {
          domain: 'https://api.example.com',
          raw_spec: specFor('https://api.example.com/v1', ['getWeather', 'getStatus']),
        },
      },
      {
        action_id: 'action-2',
        metadata: {
          domain: 'https://api.example.com',
          raw_spec: specFor('https://api.example.com/v1', ['getForecast', 'getStatus']),
        },
      },
    ];
    let agentState = {
      actions: [`${domain}_action_action-1`, `${domain}_action_action-2`],
      tools: [
        'web_search',
        `getWeather_action_${domain}`,
        `getForecast_action_${domain}`,
        `getStatus_action_${domain}`,
      ],
    };
    const deps = {
      updateAgent: jest.fn(async (_query, data) => {
        agentState = data;
      }),
      deleteAction: jest.fn(async ({ actionId }) => {
        const index = stored.findIndex((item) => item.action_id === actionId);
        if (index >= 0) stored.splice(index, 1);
        return index >= 0;
      }),
      deleteTokens: jest.fn(async () => undefined),
      getActions: jest.fn(async ({ actionId }) => {
        const ids = Array.isArray(actionId) ? actionId : [actionId];
        return stored.filter((item) => ids.includes(item.action_id));
      }),
    };

    const first = await deleteActionForRequest(
      {
        agentId: 'agent-1',
        actionId: 'action-1',
        actions: agentState.actions,
        tools: agentState.tools,
        userId: 'user-1',
      },
      deps,
    );

    expect(first).toBe('deleted');
    expect(agentState.actions).toEqual([`${domain}_action_action-2`]);
    expect(agentState.tools).toEqual([
      'web_search',
      `getForecast_action_${domain}`,
      `getStatus_action_${domain}`,
    ]);

    const second = await deleteActionForRequest(
      {
        agentId: 'agent-1',
        actionId: 'action-2',
        actions: agentState.actions,
        tools: agentState.tools,
        userId: 'user-1',
      },
      deps,
    );

    expect(second).toBe('deleted');
    expect(agentState.actions).toEqual([]);
    expect(agentState.tools).toEqual(['web_search']);
  });

  it('keeps shared-domain tools when a surviving sibling lacks a parseable OpenAPI spec', async () => {
    const domain = 'api---example---com';
    const stored = [
      {
        action_id: 'action-1',
        metadata: {
          domain: 'https://api.example.com',
          raw_spec: specFor('https://api.example.com/v1', ['getWeather', 'getStatus']),
        },
      },
      {
        action_id: 'action-2',
        metadata: {
          domain: 'https://api.example.com',
        },
      },
    ];
    let agentState = {
      actions: [`${domain}_action_action-1`, `${domain}_action_action-2`],
      tools: ['web_search', `getWeather_action_${domain}`, `getStatus_action_${domain}`],
    };

    const outcome = await deleteActionForRequest(
      {
        agentId: 'agent-1',
        actionId: 'action-1',
        actions: agentState.actions,
        tools: agentState.tools,
        userId: 'user-1',
      },
      {
        updateAgent: async (_query, data) => {
          agentState = data;
        },
        deleteAction: async () => true,
        deleteTokens: async () => undefined,
        getActions: async ({ actionId }) => {
          const ids = Array.isArray(actionId) ? actionId : [actionId];
          return stored.filter((item) => ids.includes(item.action_id));
        },
      },
    );

    expect(outcome).toBe('deleted');
    expect(agentState.actions).toEqual([`${domain}_action_action-2`]);
    expect(agentState.tools).toEqual([
      'web_search',
      `getWeather_action_${domain}`,
      `getStatus_action_${domain}`,
    ]);
  });
});

describe('listEditableAttachedActions', () => {
  it('can list agents without usable refs or action tools when action storage is unavailable', async () => {
    const data = [
      { id: 'empty', actions: [], tools: [] },
      { id: 'missing' },
      { id: 'invalid', actions: [null, 'bad_action_'], tools: [42, 'search', 'x_action_y_mcp_z'] },
    ];
    await expect(
      listEditableAttachedActions(['editable'], {
        getListAgentsByAccess: async () => ({ data }),
        getActions: async () => {
          throw new Error('unavailable');
        },
      }),
    ).resolves.toEqual([]);
  });

  it.each([{ actions: ['ex---test_action_live'] }, { tools: ['echo_action_ex---test'] }])(
    'keeps matches for a later agent with %j',
    async (attachment) => {
      const data = [{ id: 'empty' }, { id: 'agent', ...attachment }];
      const live = { agent_id: 'agent', action_id: 'live', metadata: { domain: 'ex.test' } };
      const rows = [
        { ...live, agent_id: 'empty' },
        { ...live, action_id: 'detached', metadata: { domain: 'other.test' } },
        live,
      ];
      await expect(
        listEditableAttachedActions(['editable'], {
          getListAgentsByAccess: async () => ({ data }),
          getActions: async ({ agentId }) => rows.filter((row) => agentId.includes(row.agent_id)),
        }),
      ).resolves.toEqual([live]);
    },
  );
});
