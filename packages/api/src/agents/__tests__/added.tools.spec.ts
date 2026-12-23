import { FileSources } from 'librechat-data-provider';
import type {
  AgentModelParameters,
  TConversation,
  TEphemeralAgent,
  TModelSpec,
} from 'librechat-data-provider';
import type { LoadAddedAgentDeps } from '../added';
import { loadEphemeralAgent } from '../load';
import { loadAddedAgent } from '../added';

/** `vault` and `crm` are hidden from the chat picker, so a spec that lists them pins them. */
const server = { type: 'streamable-http' as const, url: 'https://example.invalid/mcp' };
const hidden = { ...server, chatMenu: false };
const servers = { jira: server, github: server, vault: hidden, crm: hidden };

const deps: LoadAddedAgentDeps = {
  getAgent: async () => null,
  getMCPServerTools: async (_userId, server) => ({ [`lookup_mcp_${server}`]: {} }),
  getAccessibleMCPServers: async () => servers,
};

const spec = (name: string, extra: Partial<TModelSpec> = {}) =>
  ({ name, label: name, preset: { endpoint: 'openAI', model: name }, ...extra }) as TModelSpec;

/** The badge row's toggles for a spec, as `applyModelSpecEphemeralAgent` seeds them. */
const seed = (s: TModelSpec): TEphemeralAgent => ({
  mcp: s.mcpServers ?? [],
  web_search: s.webSearch ?? false,
  file_search: s.fileSearch ?? false,
  execute_code: s.executeCode ?? false,
  memory: s.memory ?? false,
});

/** Primary on spec `a` through the real loader, then the added pane on spec `b`. */
async function addedTools(a: TModelSpec, b: TModelSpec, toggles?: TEphemeralAgent) {
  const req = {
    user: { id: 'user123' },
    body: { spec: a.name, ephemeralAgent: toggles },
    config: {
      config: {},
      fileStrategy: FileSources.local as const,
      imageOutputType: 'png',
      modelSpecs: { list: [a, b], enforce: false, prioritize: false },
    },
  };
  const primary = await loadEphemeralAgent(
    {
      req,
      spec: a.name,
      endpoint: 'openAI',
      model_parameters: { model: a.name } as AgentModelParameters,
    },
    deps,
  );
  const added = await loadAddedAgent(
    {
      req,
      conversation: { endpoint: 'openAI', model: b.name, spec: b.name } as unknown as TConversation,
      primaryAgent: primary,
    },
    deps,
  );
  return added?.tools;
}

describe('an added pane on another spec', () => {
  test.each<[string, TModelSpec, TModelSpec, 'seed' | TEphemeralAgent | undefined, string[]]>([
    ['spec A pins a hidden server', spec('a', { mcpServers: ['vault'] }), spec('b'), 'seed', []],
    ['spec A asks the user', spec('a', { askUserQuestion: true }), spec('b'), 'seed', []],
    [
      'spec B hides its badges and forces web search',
      spec('a'),
      spec('b', { hideBadgeRow: true, webSearch: true }),
      'seed',
      ['web_search'],
    ],
    [
      'spec B pins a hidden server',
      spec('a'),
      spec('b', { mcpServers: ['crm'] }),
      'seed',
      ['lookup_mcp_crm'],
    ],
    [
      'spec B asks the user',
      spec('a'),
      spec('b', { askUserQuestion: true }),
      'seed',
      ['ask_user_question'],
    ],
    [
      'the request leaves web search unset',
      spec('a', { webSearch: true }),
      spec('b'),
      undefined,
      [],
    ],
    [
      'spec A overrides the MCP selection',
      spec('a', { hideBadgeRow: true, mcpServers: ['jira'] }),
      spec('b'),
      { mcp: ['github'] },
      ['lookup_mcp_github'],
    ],
    [
      'badge toggles still drive both panes',
      spec('a', { webSearch: true }),
      spec('b'),
      'seed',
      ['web_search'],
    ],
  ])('%s', async (_name, a, b, toggles, expected) => {
    const request = toggles === 'seed' ? seed(a) : toggles;
    expect(await addedTools(a, b, request)).toEqual(expected);
  });
});
