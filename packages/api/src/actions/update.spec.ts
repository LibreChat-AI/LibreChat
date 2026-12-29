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

import { AuthTypeEnum, AuthorizationTypeEnum, Constants } from 'librechat-data-provider';
import type { ActionMetadata } from 'librechat-data-provider';
import {
  buildActionOAuthTokenDeleteQueries,
  deleteActionForRequest,
  legacyActionDomainEncode,
  listEditableAttachedActions,
  planAgentActionUpdate,
  getAgentActionWriteStatus,
  planActionSave,
  planActionSaveForRequest,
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

describe('action tool ownership across delete, update, and add', () => {
  type StoredActionSpec = {
    id: string;
    refDomain: string;
    domain?: string;
    ops?: string[] | null;
    listed?: boolean;
  };
  type CaseOp =
    | { kind: 'delete'; actionId: string }
    | { kind: 'update'; actionId: string; domain: string; encoded: string; ops: string[] }
    | { kind: 'add'; actionId: string; domain: string; encoded: string; ops: string[] };

  const b64 = (host: string) => Buffer.from(host).toString('base64').substring(0, 10);
  const weather = b64('weather.example.com');
  const news = b64('news.example.org');
  const git = b64('api.github.com'); // collides with api.gitlab.com
  const apiLower = b64('api.example.com');
  const apiUpper = b64('API.Example.com');
  const legacyHttps = 'aHR0cHM6Ly';
  const legacyHttp = 'aHR0cDovL2';

  const makeStored = (entry: StoredActionSpec) => ({
    action_id: entry.id,
    agent_id: 'agent-1',
    metadata: {
      ...(entry.domain ? { domain: entry.domain } : {}),
      ...(entry.ops ? { raw_spec: specFor(entry.domain ?? 'https://example.com', entry.ops) } : {}),
    },
  });

  const cases: Array<
    [
      name: string,
      storedTools: string[],
      actions: StoredActionSpec[],
      op: CaseOp,
      expectedTools: string[],
    ]
  > = [
    [
      'delete one of two same-host actions preserves distinct and shared sibling ops',
      [
        'web_search',
        `getWeather_action_${weather}`,
        `getForecast_action_${weather}`,
        `getStatus_action_${weather}`,
      ],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['getWeather', 'getStatus'],
        },
        {
          id: 'a2',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['getForecast', 'getStatus'],
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      ['web_search', `getForecast_action_${weather}`, `getStatus_action_${weather}`],
    ],
    [
      'delete the last action on a host removes all of its tools',
      ['web_search', `getForecast_action_${weather}`, `getStatus_action_${weather}`],
      [
        {
          id: 'a2',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['getForecast', 'getStatus'],
        },
      ],
      { kind: 'delete', actionId: 'a2' },
      ['web_search'],
    ],
    [
      'delete one of two hosts sharing a 10-char base64 key keeps the survivor ops',
      [`listRepos_action_${git}`, `listProjects_action_${git}`, `search_action_${git}`],
      [
        {
          id: 'gh',
          refDomain: git,
          domain: 'https://api.github.com',
          ops: ['listRepos', 'search'],
        },
        {
          id: 'gl',
          refDomain: git,
          domain: 'https://api.gitlab.com',
          ops: ['listProjects', 'search'],
        },
      ],
      { kind: 'delete', actionId: 'gh' },
      [`listProjects_action_${git}`, `search_action_${git}`],
    ],
    [
      'delete the only action removes stale host-key tools not in its current spec',
      ['web_search', `getOld_action_${weather}`, `getNew_action_${weather}`],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['getNew'],
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      ['web_search'],
    ],
    [
      'delete listed action does not reactivate unlisted legacy HTTPS action tool on shared protocol key',
      [`a_action_${weather}`, `b_action_${legacyHttps}`],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['a'],
        },
        {
          id: 'b1',
          refDomain: legacyHttps,
          domain: 'https://news.example.org',
          ops: ['b'],
          listed: false,
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      [],
    ],
    [
      'delete listed action does not reactivate unlisted legacy HTTP action tool sharing 10-char http prefix',
      [`a_action_${apiLower}`, `b_action_${legacyHttp}`],
      [
        {
          id: 'a1',
          refDomain: apiLower,
          domain: 'http://api.example.com',
          ops: ['a'],
        },
        {
          id: 'b1',
          refDomain: legacyHttp,
          domain: 'http://news.example.org',
          ops: ['b'],
          listed: false,
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      [],
    ],
    [
      'delete a legacy attachment removes a stale operation it never declared',
      [`read_action_${legacyHttps}`, `write_action_${legacyHttps}`],
      [
        {
          id: 'a1',
          refDomain: legacyHttps,
          domain: 'https://weather.example.com',
          ops: ['read'],
        },
        {
          id: 'b1',
          refDomain: legacyHttps,
          domain: 'https://news.example.org',
          ops: ['write'],
          listed: false,
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      [],
    ],
    [
      'delete one of two different HTTPS hosts drops its new-form and exclusive legacy tools while keeping shared legacy op',
      [
        `search_action_${weather}`,
        `getWeather_action_${weather}`,
        `search_action_${news}`,
        `getNews_action_${news}`,
        `search_action_${legacyHttps}`,
        `getWeather_action_${legacyHttps}`,
      ],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['search', 'getWeather'],
        },
        {
          id: 'a2',
          refDomain: news,
          domain: 'https://news.example.org',
          ops: ['search', 'getNews'],
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      [`search_action_${news}`, `getNews_action_${news}`, `search_action_${legacyHttps}`],
    ],
    [
      'delete with an unreadable surviving HTTPS sibling keeps only tools under the shared legacy key',
      [`search_action_${weather}`, `search_action_${news}`, `search_action_${legacyHttps}`],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['search'],
        },
        { id: 'a2', refDomain: news, domain: 'https://news.example.org', ops: null },
      ],
      { kind: 'delete', actionId: 'a1' },
      [`search_action_${news}`, `search_action_${legacyHttps}`],
    ],
    [
      'delete with upper and lower case of the same host preserves surviving lowercase ops',
      [
        `getWeather_action_${apiUpper}`,
        `getStatus_action_${apiUpper}`,
        `getForecast_action_${apiLower}`,
        `getStatus_action_${apiLower}`,
      ],
      [
        {
          id: 'a1',
          refDomain: apiUpper,
          domain: 'https://API.Example.com',
          ops: ['getWeather', 'getStatus'],
        },
        {
          id: 'a2',
          refDomain: apiLower,
          domain: 'https://api.example.com',
          ops: ['getForecast', 'getStatus'],
        },
      ],
      { kind: 'delete', actionId: 'a1' },
      [`getForecast_action_${apiLower}`, `getStatus_action_${apiLower}`],
    ],
    [
      'update one of two colliding-key hosts off a shared op keeps it for the survivor',
      [`listRepos_action_${git}`, `listProjects_action_${git}`, `search_action_${git}`],
      [
        {
          id: 'gh',
          refDomain: git,
          domain: 'https://api.github.com',
          ops: ['listRepos', 'search'],
        },
        {
          id: 'gl',
          refDomain: git,
          domain: 'https://api.gitlab.com',
          ops: ['listProjects', 'search'],
        },
      ],
      {
        kind: 'update',
        actionId: 'gh',
        domain: 'https://api.github.com',
        encoded: git,
        ops: ['listRepos'],
      },
      [`listProjects_action_${git}`, `search_action_${git}`, `listRepos_action_${git}`],
    ],
    [
      'update one of two different HTTPS hosts drops its removed new-form op while keeping shared legacy op',
      [
        `search_action_${weather}`,
        `getWeather_action_${weather}`,
        `search_action_${news}`,
        `search_action_${legacyHttps}`,
      ],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['search', 'getWeather'],
        },
        {
          id: 'a2',
          refDomain: news,
          domain: 'https://news.example.org',
          ops: ['search'],
        },
      ],
      {
        kind: 'update',
        actionId: 'a1',
        domain: 'https://weather.example.com',
        encoded: weather,
        ops: ['getWeather'],
      },
      [`search_action_${news}`, `search_action_${legacyHttps}`, `getWeather_action_${weather}`],
    ],
    [
      'update with an unreadable surviving HTTPS sibling drops updated host op and keeps shared legacy key',
      [`search_action_${weather}`, `search_action_${news}`, `search_action_${legacyHttps}`],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['search'],
        },
        { id: 'a2', refDomain: news, domain: 'https://news.example.org', ops: null },
      ],
      {
        kind: 'update',
        actionId: 'a1',
        domain: 'https://weather.example.com',
        encoded: weather,
        ops: ['getWeather'],
      },
      [`search_action_${news}`, `search_action_${legacyHttps}`, `getWeather_action_${weather}`],
    ],
    [
      'update the only action removes stale host-key tools not in its stored spec',
      ['web_search', `getOld_action_${weather}`, `getNew_action_${weather}`],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['getNew'],
        },
      ],
      {
        kind: 'update',
        actionId: 'a1',
        domain: 'https://weather.example.com',
        encoded: weather,
        ops: ['getFinal'],
      },
      ['web_search', `getFinal_action_${weather}`],
    ],
    [
      'update listed action keeps unlisted legacy HTTPS action tool on shared protocol key',
      [`a_action_${weather}`, `b_action_${legacyHttps}`],
      [
        {
          id: 'a1',
          refDomain: weather,
          domain: 'https://weather.example.com',
          ops: ['a'],
        },
        {
          id: 'b1',
          refDomain: legacyHttps,
          domain: 'https://news.example.org',
          ops: ['b'],
          listed: false,
        },
      ],
      {
        kind: 'update',
        actionId: 'a1',
        domain: 'https://weather.example.com',
        encoded: weather,
        ops: ['c'],
      },
      [`b_action_${legacyHttps}`, `c_action_${weather}`],
    ],
    [
      'update listed action keeps unlisted legacy HTTP action tool sharing 10-char http prefix',
      [`a_action_${apiLower}`, `b_action_${legacyHttp}`],
      [
        {
          id: 'a1',
          refDomain: apiLower,
          domain: 'http://api.example.com',
          ops: ['a'],
        },
        {
          id: 'b1',
          refDomain: legacyHttp,
          domain: 'http://news.example.org',
          ops: ['b'],
          listed: false,
        },
      ],
      {
        kind: 'update',
        actionId: 'a1',
        domain: 'http://api.example.com',
        encoded: apiLower,
        ops: ['c'],
      },
      [`b_action_${legacyHttp}`, `c_action_${apiLower}`],
    ],
    [
      'add a new HTTPS action keeps an existing host old-short tool with the same operation name',
      [`search_action_${legacyHttps}`, `getNews_action_${news}`],
      [
        {
          id: 'a2',
          refDomain: news,
          domain: 'https://news.example.org',
          ops: ['search', 'getNews'],
        },
      ],
      {
        kind: 'add',
        actionId: 'a1',
        domain: 'https://weather.example.com',
        encoded: weather,
        ops: ['search'],
      },
      [`search_action_${legacyHttps}`, `getNews_action_${news}`, `search_action_${weather}`],
    ],
  ];

  it.each(cases)('%s', async (_name, storedTools, actionSpecs, op, expectedTools) => {
    const mutableConstants = Constants as { ENCODED_DOMAIN_LENGTH: number };
    const originalLength = mutableConstants.ENCODED_DOMAIN_LENGTH;
    mutableConstants.ENCODED_DOMAIN_LENGTH = 10;
    try {
      const storedDocs = actionSpecs.map(makeStored);
      const listedIds = new Set(
        actionSpecs.filter((entry) => entry.listed !== false).map((entry) => entry.id),
      );
      const agentActions = actionSpecs
        .filter((entry) => entry.listed !== false)
        .map((entry) => `${entry.refDomain}_action_${entry.id}`);

      if (op.kind === 'delete') {
        let updatedTools = storedTools;
        const primaryReads: Array<boolean | undefined> = [];
        await deleteActionForRequest(
          {
            agentId: 'agent-1',
            actionId: op.actionId,
            actions: agentActions,
            tools: storedTools,
            userId: 'user-1',
          },
          {
            updateAgent: async (_query, data) => {
              updatedTools = data.tools;
            },
            deleteAction: async () => true,
            deleteTokens: async () => undefined,
            getActions: async ({ actionId }, _sensitive, options) => {
              primaryReads.push(options?.primary);
              const ids = Array.isArray(actionId) ? actionId : [actionId];
              return storedDocs.filter((doc) => ids.includes(doc.action_id));
            },
          },
        );
        expect(primaryReads.every((flag) => flag === true)).toBe(true);
        expect(updatedTools).toEqual(expectedTools);
        return;
      }

      const storedTarget =
        op.kind === 'update' ? storedDocs.find((doc) => doc.action_id === op.actionId) : undefined;
      const siblingActions = storedDocs.filter(
        (doc) => listedIds.has(doc.action_id) && doc.action_id !== op.actionId,
      );
      const planned = planActionSave({
        agentId: 'agent-1',
        requestedActionId: op.kind === 'update' ? op.actionId : undefined,
        storedAction: storedTarget,
        siblingActions,
        agentActions,
        agentTools: storedTools,
        incomingFunctions: op.ops.map(toolFor),
        incomingMetadata: {
          domain: op.domain,
          raw_spec: specFor(op.domain, op.ops),
        },
        encodedDomain: op.encoded,
        legacyDomain: legacyActionDomainEncode(op.domain),
        previousLegacyDomain: legacyActionDomainEncode(storedTarget?.metadata?.domain),
        createId: () => op.actionId,
      });

      expect(planned.ok).toBe(true);
      if (planned.ok) {
        expect(planned.value.tools).toEqual(expectedTools);
      }
    } finally {
      mutableConstants.ENCODED_DOMAIN_LENGTH = originalLength;
    }
  });

  it('reads sibling ownership metadata from the primary when planning a save', async () => {
    const getActions = jest.fn(async () => []);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await planActionSaveForRequest(
      {
        agentId: 'agent-1',
        agentActions: [`${weather}_action_a2`],
        agentTools: [`getForecast_action_${weather}`],
        incomingFunctions: [toolFor('getWeather')],
        incomingMetadata: {
          domain: 'https://weather.example.com',
          raw_spec: specFor('https://weather.example.com', ['getWeather']),
        },
        encodedDomain: weather,
        legacyDomain: legacyHttps,
        createId: () => 'a1',
      },
      { actions: { allowedDomains: ['only-allowed.invalid'] } },
      res as never,
      { getActions },
    );

    expect(getActions).toHaveBeenCalledWith({ actionId: ['a2'], agentId: 'agent-1' }, true, {
      primary: true,
    });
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
