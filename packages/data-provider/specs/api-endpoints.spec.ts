/**
 * @jest-environment jsdom
 */
import * as endpoints from '../src/api-endpoints';
import {
  agentQueuedTurn,
  buildLoginRedirectUrl,
  getSharedLinks,
  agentQueuedTurnsByConversation,
  enableTwoFactorSetup,
  confirmTwoFactorSetup,
  acknowledgeTwoFactorSetup,
  finalizeTwoFactorSetup,
  cancelTwoFactorSetup,
  messageToolCallPart,
  subagentThreadMessages,
  subagentThreadMessagesPage,
  subagentThreadToolCallPart,
} from '../src/api-endpoints';
import { ResourceType } from '../src/accessPermissions';
import { generationServer } from '../src/createPayload';
import * as dataService from '../src/data-service';
import request from '../src/request';

describe('buildLoginRedirectUrl', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('builds a login URL from explicit args', () => {
    const result = buildLoginRedirectUrl('/c/new', '?q=hello', '');
    expect(result).toBe('/login?redirect_to=%2Fc%2Fnew%3Fq%3Dhello');
  });

  it('encodes complex paths with query and hash', () => {
    const result = buildLoginRedirectUrl('/c/new', '?q=hello&submit=true', '#section');
    expect(result).toContain('redirect_to=');
    const encoded = result.split('redirect_to=')[1];
    expect(decodeURIComponent(encoded)).toBe('/c/new?q=hello&submit=true#section');
  });

  it('falls back to window.location when no args provided', () => {
    window.history.replaceState({}, '', '/c/abc123?model=gpt-4#msg-5');
    const result = buildLoginRedirectUrl();
    const encoded = result.split('redirect_to=')[1];
    expect(decodeURIComponent(encoded)).toBe('/c/abc123?model=gpt-4#msg-5');
  });

  it('returns plain /login when all location parts are empty (root)', () => {
    window.history.replaceState({}, '', '/');
    const result = buildLoginRedirectUrl();
    expect(result).toBe('/login');
  });

  it('returns plain /login when pathname is /login (prevents recursive redirect)', () => {
    const result = buildLoginRedirectUrl('/login', '?redirect_to=%2Fc%2Fnew', '');
    expect(result).toBe('/login');
  });

  it('returns plain /login when window.location is already /login', () => {
    window.history.replaceState({}, '', '/login?redirect_to=%2Fc%2Fabc');
    const result = buildLoginRedirectUrl();
    expect(result).toBe('/login');
  });

  it('returns plain /login for /login sub-paths', () => {
    const result = buildLoginRedirectUrl('/login/2fa', '', '');
    expect(result).toBe('/login');
  });

  it('returns plain /login for basename-prefixed /login (e.g. /librechat/login)', () => {
    window.history.replaceState({}, '', '/librechat/login?redirect_to=%2Fc%2Fabc');
    const result = buildLoginRedirectUrl();
    expect(result).toBe('/login');
  });

  it('returns plain /login for basename-prefixed /login sub-paths', () => {
    const result = buildLoginRedirectUrl('/librechat/login/2fa', '', '');
    expect(result).toBe('/login');
  });

  it('returns plain /login for root path (no pointless redirect_to=/)', () => {
    const result = buildLoginRedirectUrl('/', '', '');
    expect(result).toBe('/login');
    expect(result).not.toContain('redirect_to');
  });

  it('does NOT match paths where "login" is a substring of a segment', () => {
    const result = buildLoginRedirectUrl('/c/loginhistory', '', '');
    expect(result).toContain('redirect_to=');
    expect(decodeURIComponent(result.split('redirect_to=')[1])).toBe('/c/loginhistory');
  });
});

describe('getSharedLinks', () => {
  it('encodes search and cursor values exactly once', () => {
    const result = getSharedLinks(
      25,
      'createdAt',
      'desc',
      '100% ready & waiting',
      '2030-01-01T00:00:00.000Z',
    );

    expect(result).toBe(
      '/api/share?pageSize=25&sortBy=createdAt&sortDirection=desc&search=100%25%20ready%20%26%20waiting&cursor=2030-01-01T00%3A00%3A00.000Z',
    );
  });
});

describe('agent queued turns', () => {
  it('encodes conversation identity exactly once', () => {
    expect(agentQueuedTurnsByConversation('conversation/a b')).toBe(
      '/api/agents/chat/queued-turns?conversationId=conversation%2Fa%20b',
    );
  });

  it('encodes deduplicated known request identities as repeated bounded query values', () => {
    expect(
      agentQueuedTurnsByConversation('conversation/one', [
        'request/one',
        'request,two',
        'request/one',
      ]),
    ).toBe(
      '/api/agents/chat/queued-turns?conversationId=conversation%2Fone&clientRequestIds=request%2Fone&clientRequestIds=request%2Ctwo',
    );
  });

  it('encodes queued-turn identity as one path segment', () => {
    expect(agentQueuedTurn('turn/a b')).toBe('/api/agents/chat/queued-turns/turn%2Fa%20b');
  });
});

describe('required two-factor setup endpoints', () => {
  it('uses the purpose-specific setup paths', () => {
    expect(enableTwoFactorSetup()).toBe('/api/auth/2fa/setup');
    expect(confirmTwoFactorSetup()).toBe('/api/auth/2fa/setup/confirm');
    expect(acknowledgeTwoFactorSetup()).toBe('/api/auth/2fa/setup/acknowledge');
    expect(finalizeTwoFactorSetup()).toBe('/api/auth/2fa/setup/finalize');
    expect(cancelTwoFactorSetup()).toBe('/api/auth/2fa/setup/cancel');
  });
});

describe('child thread read endpoints', () => {
  it('reads a child thread through its parent, encoding both ids', () => {
    expect(subagentThreadMessages('parent/1', 'thread 2')).toBe(
      '/api/convos/parent%2F1/subagents/thread%202/messages',
    );
  });

  it('asks for one page of a thread, and for the page before a cursor', () => {
    expect(subagentThreadMessagesPage('parent/1', 'thread 2', { limit: 50 })).toBe(
      '/api/convos/parent%2F1/subagents/thread%202/messages?limit=50',
    );
    expect(
      subagentThreadMessagesPage('parent/1', 'thread 2', {
        limit: 50,
        cursor: '2026-11-15T10:00:00.000Z|64d4f005d73ef522e1f48818',
      }),
    ).toBe(
      '/api/convos/parent%2F1/subagents/thread%202/messages?limit=50&cursor=2026-11-15T10%3A00%3A00.000Z%7C64d4f005d73ef522e1f48818',
    );
  });

  it('addresses a tool-call part under the thread, with the same identity query as a chat', () => {
    const params = {
      conversationId: 'thread 2',
      messageId: 'task:assistant',
      partIndex: 3,
      toolCallId: 'call/1',
      stepId: 'step 1',
    };

    expect(subagentThreadToolCallPart('parent/1', params)).toBe(
      '/api/convos/parent%2F1/subagents/thread%202/messages/task%3Aassistant/parts/3?toolCallId=call%2F1&stepId=step%201',
    );
    expect(messageToolCallPart(params)).toBe(
      '/api/messages/thread%202/task%3Aassistant/parts/3?toolCallId=call%2F1&stepId=step%201',
    );
  });

  it('omits the query when the part has no identity', () => {
    expect(
      subagentThreadToolCallPart('parent', {
        conversationId: 'thread',
        messageId: 'm',
        partIndex: 0,
      }),
    ).toBe('/api/convos/parent/subagents/thread/messages/m/parts/0');
  });
});

describe('request address id encoding', () => {
  const ORDINARY_IDS = ['item_123', 'new', 'undefined'];
  const SPECIAL_ID = 'a/b?c#d%20e f';
  const ENCODED_SPECIAL_ID = encodeURIComponent(SPECIAL_ID);

  type PathCase = [string, (id: string) => string, (segment: string) => string];

  const PATH_CASES: PathCase[] = [
    [
      'messages (conversation)',
      (id) => endpoints.messages({ conversationId: id }),
      (s) => `/api/messages/${s}`,
    ],
    [
      'messages (message)',
      (id) => endpoints.messages({ conversationId: 'c1', messageId: id }),
      (s) => `/api/messages/c1/${s}`,
    ],
    [
      'messagesArtifacts',
      (id) => endpoints.messagesArtifacts(id),
      (s) => `/api/messages/artifact/${s}`,
    ],
    ['shareMessages', (id) => endpoints.shareMessages(id), (s) => `/api/share/${s}`],
    ['forkSharedMessages', (id) => endpoints.forkSharedMessages(id), (s) => `/api/share/${s}/fork`],
    [
      'sharedStartupConfig',
      (id) => endpoints.sharedStartupConfig(id),
      (s) => `/api/share/${s}/config`,
    ],
    ['getSharedLink', (id) => endpoints.getSharedLink(id), (s) => `/api/share/link/${s}`],
    ['createSharedLink', (id) => endpoints.createSharedLink(id), (s) => `/api/share/${s}`],
    ['updateSharedLink', (id) => endpoints.updateSharedLink(id), (s) => `/api/share/${s}`],
    ['chatArtifacts', (id) => endpoints.chatArtifacts(id), (s) => `/api/share/link/${s}/artifacts`],
    [
      'sharedArtifact',
      (id) => endpoints.sharedArtifact(id, id, 2),
      (s) => `/api/share/${s}/artifacts/${s}/versions/2`,
    ],
    [
      'sharedArtifactEmbeds',
      (id) => endpoints.sharedArtifactEmbeds(id),
      (s) => `/api/share/${s}/artifacts/embeds`,
    ],
    ['sharedFile', (id) => endpoints.sharedFile(id, id), (s) => `/api/share/${s}/files/${s}`],
    ['revokeUserKey', (id) => endpoints.revokeUserKey(id), (s) => `/api/keys/${s}`],
    ['apiKeyById', (id) => endpoints.apiKeyById(id), (s) => `/api/api-keys/${s}`],
    ['conversationById', (id) => endpoints.conversationById(id), (s) => `/api/convos/${s}`],
    [
      'conversationIfFound',
      (id) => endpoints.conversationIfFound(id),
      (s) => `/api/convos/${s}?missing=empty`,
    ],
    ['mcpReinitialize', (id) => endpoints.mcpReinitialize(id), (s) => `/api/mcp/${s}/reinitialize`],
    ['mcpAuthValues', (id) => endpoints.mcpAuthValues(id), (s) => `/api/mcp/${s}/auth-values`],
    ['cancelMCPOAuth', (id) => endpoints.cancelMCPOAuth(id), (s) => `/api/mcp/oauth/cancel/${s}`],
    ['mcpOAuthBind', (id) => endpoints.mcpOAuthBind(id), (s) => `/api/mcp/${s}/oauth/bind`],
    [
      'actionOAuthBind',
      (id) => endpoints.actionOAuthBind(id),
      (s) => `/api/actions/${s}/oauth/bind`,
    ],
    ['mcpServer', (id) => endpoints.mcpServer(id), (s) => `/api/mcp/servers/${s}`],
    [
      'addPromptToGroup',
      (id) => endpoints.addPromptToGroup(id),
      (s) => `/api/prompts/groups/${s}/prompts`,
    ],
    [
      'agents (segments)',
      (id) => endpoints.agents({ path: [id, 'expanded'] }),
      (s) => `/api/agents/${s}/expanded`,
    ],
    [
      'agentSecrets',
      (id) => endpoints.agentSecrets(id, id),
      (s) => `/api/agents/${s}/secrets/${s}`,
    ],
    [
      'ownAgentSecrets',
      (id) => endpoints.ownAgentSecrets(id, id),
      (s) => `/api/agents/secrets/mine/${s}/${s}`,
    ],
    [
      'revertAgentVersion',
      (id) => endpoints.revertAgentVersion(id),
      (s) => `/api/agents/${s}/revert`,
    ],
    ['agentFiles', (id) => endpoints.agentFiles(id), (s) => `/api/files/agent/${s}`],
    ['getPromptGroup', (id) => endpoints.getPromptGroup(id), (s) => `/api/prompts/groups/${s}`],
    ['getPrompt', (id) => endpoints.getPrompt(id), (s) => `/api/prompts/${s}`],
    [
      'recordPromptGroupUsage',
      (id) => endpoints.recordPromptGroupUsage(id),
      (s) => `/api/prompts/groups/${s}/use`,
    ],
    [
      'deletePrompt',
      (id) => endpoints.deletePrompt({ _id: id, groupId: id }),
      (s) => `/api/prompts/${s}?groupId=${s}`,
    ],
    [
      'toolFavorite',
      (id) => endpoints.toolFavorite(id, id),
      (s) => `/api/user/settings/favorites/tools/${s}/${s}`,
    ],
    ['conversationTags', (id) => endpoints.conversationTags(id), (s) => `/api/tags/${s}`],
    [
      'addTagToConversation',
      (id) => endpoints.addTagToConversation(id),
      (s) => `/api/tags/convo/${s}`,
    ],
    ['feedback', (id) => endpoints.feedback(id, id), (s) => `/api/messages/${s}/${s}/feedback`],
    [
      'getAccessRoles',
      (id) => endpoints.getAccessRoles(id as ResourceType),
      (s) => `/api/permissions/${s}/roles`,
    ],
    [
      'getResourcePermissions',
      (id) => endpoints.getResourcePermissions(ResourceType.AGENT, id),
      (s) => `/api/permissions/agent/${s}`,
    ],
    [
      'updateResourcePermissions',
      (id) => endpoints.updateResourcePermissions(ResourceType.AGENT, id),
      (s) => `/api/permissions/agent/${s}`,
    ],
    [
      'getEffectivePermissions',
      (id) => endpoints.getEffectivePermissions(ResourceType.AGENT, id),
      (s) => `/api/permissions/agent/${s}/effective`,
    ],
    [
      'getAllEffectivePermissions',
      (id) => endpoints.getAllEffectivePermissions(id as ResourceType),
      (s) => `/api/permissions/${s}/effective/all`,
    ],
    ['generationServer', (id) => generationServer(id), (s) => `/api/agents/chat/${s}`],
  ];

  it.each(PATH_CASES)(
    '%s preserves ordinary ids, encodes special ids once, and rejects dot segments',
    (_name, build, expected) => {
      for (const ordinary of ORDINARY_IDS) {
        expect(build(ordinary)).toBe(expected(ordinary));
      }
      expect(build(SPECIAL_ID)).toBe(expected(ENCODED_SPECIAL_ID));
      expect(() => build('.')).toThrow('Invalid path segment');
      expect(() => build('..')).toThrow('Invalid path segment');
    },
  );

  it.each([
    [
      'userKeyQuery',
      endpoints.userKeyQuery(ORDINARY_IDS[0]),
      `/api/keys?name=${ORDINARY_IDS[0]}`,
      endpoints.userKeyQuery(SPECIAL_ID),
      `/api/keys?name=${ENCODED_SPECIAL_ID}`,
    ],
    [
      'search',
      endpoints.search(ORDINARY_IDS[0], 'cur_1'),
      `/api/search?q=${ORDINARY_IDS[0]}&cursor=cur_1`,
      endpoints.search(SPECIAL_ID, 'cur/2?x=1'),
      `/api/search?q=${ENCODED_SPECIAL_ID}&cursor=${encodeURIComponent('cur/2?x=1')}`,
    ],
    [
      'agents static multi-segment path',
      endpoints.agents({ path: 'tools/calls' }),
      '/api/agents/tools/calls',
      endpoints.agents({ path: 'tools/a?b#c/calls' }),
      '/api/agents/tools/a%3Fb%23c/calls',
    ],
    [
      'artifactFile multi-segment path',
      endpoints.artifactFile(ORDINARY_IDS[0], 1, 'dir/file.txt'),
      `/api/artifacts/${ORDINARY_IDS[0]}/versions/1/files/dir/file.txt`,
      endpoints.artifactFile(SPECIAL_ID, 1, 'dir/a?b#c%20d e.txt'),
      `/api/artifacts/${ENCODED_SPECIAL_ID}/versions/1/files/dir/a%3Fb%23c%2520d%20e.txt`,
    ],
  ])(
    '%s keeps ordinary paths unchanged and encodes special characters once',
    (_name, ordinaryActual, ordinaryExpected, specialActual, specialExpected) => {
      expect(ordinaryActual).toBe(ordinaryExpected);
      expect(specialActual).toBe(specialExpected);
      expect(() => endpoints.agents({ path: 'a/../b' })).toThrow('Invalid path segment');
      expect(() => endpoints.artifactFile('a1', 1, 'dir/../file.txt')).toThrow(
        'Invalid path segment',
      );
      expect(() => endpoints.skillTree({ skillId: 's1', path: 'a/%2e%2e/b' })).toThrow(
        'Invalid path segment',
      );
    },
  );

  type ServiceCase = [
    string,
    'get' | 'getResponse' | 'post' | 'postMultiPart' | 'patch' | 'delete',
    (id: string) => Promise<unknown>,
    (segment: string) => string,
  ];

  const SERVICE_CASES: ServiceCase[] = [
    [
      'getAgentById',
      'get',
      (id) => dataService.getAgentById({ agent_id: id }),
      (s) => `/api/agents/${s}`,
    ],
    [
      'getExpandedAgentById',
      'get',
      (id) => dataService.getExpandedAgentById({ agent_id: id }),
      (s) => `/api/agents/${s}/expanded`,
    ],
    [
      'getAgentVersions',
      'get',
      (id) => dataService.getAgentVersions({ agent_id: id }),
      (s) => `/api/agents/${s}/versions`,
    ],
    [
      'updateAgent',
      'patch',
      (id) => dataService.updateAgent({ agent_id: id, data: {} }),
      (s) => `/api/agents/${s}`,
    ],
    [
      'duplicateAgent',
      'post',
      (id) => dataService.duplicateAgent({ agent_id: id }),
      (s) => `/api/agents/${s}/duplicate`,
    ],
    [
      'deleteAgent',
      'delete',
      (id) => dataService.deleteAgent({ agent_id: id }),
      (s) => `/api/agents/${s}`,
    ],
    ['getA2AAgent', 'get', (id) => dataService.getA2AAgent(id), (s) => `/api/agents/a2a/${s}`],
    [
      'updateAgentAction',
      'post',
      (id) =>
        dataService.updateAgentAction({
          agent_id: id,
          functions: [],
          metadata: { domain: 'example.com' },
        }),
      (s) => `/api/agents/actions/${s}`,
    ],
    [
      'deleteAgentAction',
      'delete',
      (id) => dataService.deleteAgentAction({ agent_id: id, action_id: id }),
      (s) => `/api/agents/actions/${s}/${s}`,
    ],
    [
      'uploadAgentAvatar',
      'postMultiPart',
      (id) => dataService.uploadAgentAvatar({ agent_id: id, formData: new FormData() }),
      (s) => `/api/files/images/agents/${s}/avatar`,
    ],
    [
      'getVerifyAgentToolAuth',
      'get',
      (id) => dataService.getVerifyAgentToolAuth({ toolId: id }),
      (s) => `/api/agents/tools/${s}/auth`,
    ],
    [
      'callTool',
      'post',
      (id) =>
        dataService.callTool({
          toolId: id as Parameters<typeof dataService.callTool>[0]['toolId'],
          toolParams: {} as Parameters<typeof dataService.callTool>[0]['toolParams'],
        }),
      (s) => `/api/agents/tools/${s}/call`,
    ],
    [
      'getFileDownload',
      'getResponse',
      (id) => dataService.getFileDownload(id, id),
      (s) => `/api/files/download/${s}/${s}`,
    ],
    [
      'getFileDownloadURL',
      'get',
      (id) => dataService.getFileDownloadURL(id, id),
      (s) => `/api/files/download-url/${s}/${s}`,
    ],
    [
      'deleteMessage',
      'delete',
      (id) => dataService.deleteMessage({ conversationId: id, messageId: id }),
      (s) => `/api/messages/${s}/${s}`,
    ],
  ];

  it.each(SERVICE_CASES)(
    'dataService.%s sends ordinary ids unchanged, encodes special ids once, and rejects dot segments',
    async (_name, method, invoke, expected) => {
      const spy = jest.spyOn(request, method).mockResolvedValue({} as never);
      try {
        await invoke(ORDINARY_IDS[0]);
        expect(spy.mock.calls[0][0]).toBe(expected(ORDINARY_IDS[0]));

        await invoke(SPECIAL_ID);
        expect(spy.mock.calls[1][0]).toBe(expected(ENCODED_SPECIAL_ID));

        await expect(Promise.resolve().then(() => invoke('.'))).rejects.toThrow(
          'Invalid path segment',
        );
        await expect(Promise.resolve().then(() => invoke('..'))).rejects.toThrow(
          'Invalid path segment',
        );
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    },
  );
});
