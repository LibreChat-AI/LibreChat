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
  legacyActionDomainEncode,
  listEditableAttachedActions,
  planAgentActionUpdate,
  getAgentActionWriteStatus,
  planActionSave,
  removeAgentActionRef,
} from './update';

const specFor = (serverUrl: string, operationId = 'echoMessage'): string =>
  JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Action API', version: '1.0.0' },
    servers: [{ url: serverUrl }],
    paths: {
      '/echo': {
        get: {
          operationId,
          responses: { 200: { description: 'OK' } },
        },
      },
    },
  });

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
