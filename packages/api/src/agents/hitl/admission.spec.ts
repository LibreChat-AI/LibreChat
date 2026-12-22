import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import { createToolPolicyHook } from '@librechat/agents';
import type { AgentToolOptions } from 'librechat-data-provider';
import type { GenericTool } from '@librechat/agents';
import type { PluginHookSource } from '~/agents/hooks/source';
import type { ToolApprovalAdmissionAgent } from './admission';
import type { ToolApprovalHook } from './hooks';
import {
  agentRunUsesCheckpointer,
  canAgentGraphPause,
  resolveScheduledPause,
  copyToolApprovalAdmissionMetadata,
} from './admission';
import { buildToolClassification, aliasMCPToolOptions } from '~/tools/classification';
import { MAX_TOOL_OPTION_ENTRIES, MAX_TOOL_OPTION_KEY_BYTES } from '../options';
import { loadToolDefinitions } from '~/tools/definitions';
import { registerMCPSignInTools } from '~/mcp/signin';
import { normalizeAgentToolKeys } from '~/mcp/utils';
import { formatMCPServerTools } from '~/mcp/tools';
import { agentUpdateSchema } from '../validation';
import { mapToolApprovalPolicy } from './policy';

const askHook: ToolApprovalHook = async () => ({ decision: 'ask' });

function pluginSource(
  hasToolApprovalHooks: PluginHookSource['hasToolApprovalHooks'],
): PluginHookSource {
  return {
    hasHooks: () => true,
    hasToolApprovalHooks,
    register: () => 0,
  };
}

describe('canAgentGraphPause', () => {
  test.each([
    ['configured tool names', { tools: ['read_file'] }, 'read_file'],
    ['loaded tool objects', { tools: [{ name: 'read_file' }] }, 'read_file'],
    ['tool definitions', { toolDefinitions: [{ name: 'read_file' }] }, 'read_file'],
    ['tool registries', { toolRegistry: new Map([['read_file', {}]]) }, 'read_file'],
  ])('discovers %s', (_label, agent, toolName) => {
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass', ask: [toolName] },
        agents: [agent],
      }),
    ).toBe(true);
  });

  test.each([
    ['initialized children', { subagentAgentConfigs: [{ tools: ['write_file'] }] }],
    ['lazy children', { lazySubagentConfigs: [{ tools: ['write_file'] }] }],
    ['graph members', { subagentGraphConfigs: [{ memberConfigs: [{ tools: ['write_file'] }] }] }],
    ['graph member metadata', { subagentGraphMemberMetadata: [{ tools: ['write_file'] }] }],
  ])('intersects approval policy with %s', (_label, agent) => {
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass', ask: ['write_*'] },
        agents: [agent],
      }),
    ).toBe(true);
  });

  describe('with an MCP sign-in tool', () => {
    const agent = (attended: boolean) => ({
      tools: [],
      ...registerMCPSignInTools({
        signIns: [
          {
            serverName: 'Notes',
            ...(attended && {
              attended: {
                signIn: async () => 'signed_in' as const,
                reload: async () => ({ toolDefinitions: [], toolRegistry: new Map() }),
              },
            }),
          },
        ],
        toolDefinitions: [],
        toolRegistry: undefined,
        selected: ['write_mcp_Notes'],
      }),
    });

    test.each([
      ['a tool the sign-in can bring is reviewed', ['write_mcp_Notes'], true, true],
      ['nobody can sign in', ['*'], false, false],
      ['only the sign-in tool matches', ['sign_in_mcp_Notes'], true, false],
    ])('answers when %s', (_label, ask, attended, expected) => {
      expect(
        canAgentGraphPause({
          policy: { enabled: true, mode: 'bypass', ask },
          agents: [agent(attended)],
        }),
      ).toBe(expected);
    });
  });

  test('fails closed for an unresolved lazy tool surface that could pause', () => {
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass', ask: ['write_*'] },
        agents: [{ lazySubagentConfigs: [{}] }],
      }),
    ).toBe(true);
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass' },
        agents: [{ lazySubagentConfigs: [{}] }],
      }),
    ).toBe(false);
  });

  test('does not match an approval rule outside the reachable tool surface', () => {
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass', ask: ['delete_*'] },
        agents: [{ tools: ['read_file'] }],
      }),
    ).toBe(false);
  });

  test('includes host-generated runtime tools in approval admission', () => {
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass', ask: ['check_background_task'] },
        agents: [{}],
        hostGeneratedToolNames: ['check_background_task'],
      }),
    ).toBe(true);
  });

  test('matches static and request-scoped rules against MCP aliases', () => {
    const agent: ToolApprovalAdmissionAgent = {
      tools: ['mcp__server__read_file'],
      mcpToolAliases: [{ name: 'mcp__server__read_file', aliasName: 'read_file' }],
    };
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass', ask: ['read_file'] },
        agents: [agent],
      }),
    ).toBe(true);
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass' },
        agents: [agent],
        resolvedProgrammaticHooks: [{ hook: askHook, matcher: '^read_file$' }],
      }),
    ).toBe(true);
  });

  test('asks deployment hook sources only about concrete runtime tool names', () => {
    const hasToolApprovalHooks = jest.fn(
      (names?: readonly string[]) => names?.includes('write_file') === true,
    );
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass' },
        agents: [{ tools: ['read_file', 'write_file'] }],
        pluginHookSource: pluginSource(hasToolApprovalHooks),
      }),
    ).toBe(true);
    expect(hasToolApprovalHooks).toHaveBeenCalledWith(['read_file']);
    expect(hasToolApprovalHooks).toHaveBeenCalledWith(['write_file']);
  });

  test('classifies top-level ask_user_question unless it is filtered or denied', () => {
    const agents = [{ tools: ['ask_user_question'] }];
    expect(canAgentGraphPause({ policy: undefined, agents })).toBe(true);
    expect(
      canAgentGraphPause({
        policy: { enabled: true, deny: ['ask_*'] },
        agents,
      }),
    ).toBe(false);
    expect(
      canAgentGraphPause({
        policy: { enabled: true },
        agents,
        askUserQuestionAdminDisabled: true,
      }),
    ).toBe(false);
  });

  test('does not promote nested ask_user_question to a parent pause capability', () => {
    expect(
      canAgentGraphPause({
        policy: undefined,
        agents: [{ subagentAgentConfigs: [{ tools: ['ask_user_question'] }] }],
      }),
    ).toBe(false);
  });
});

describe('agentRunUsesCheckpointer', () => {
  test('tracks checkpointer attachment independently from current pause capability', () => {
    const policy = { enabled: true, mode: 'bypass' as const };
    const agents = [{ tools: ['read_file'] }];
    expect(canAgentGraphPause({ policy, agents })).toBe(false);
    expect(agentRunUsesCheckpointer({ policy, agents })).toBe(true);
  });

  test('uses the same top-level ask-tool admin gate as createRun', () => {
    const agents = [{ tools: ['ask_user_question'] }];
    expect(agentRunUsesCheckpointer({ policy: undefined, agents })).toBe(true);
    expect(
      agentRunUsesCheckpointer({
        policy: undefined,
        agents,
        askUserQuestionAdminDisabled: true,
      }),
    ).toBe(false);
  });
});

for (const mode of ['ask', 'chat', 'always'] as const) {
  test.each([
    { tools: ['selected_mcp_db'] },
    { tools: [{ name: 'selected_mcp_db' }] },
    { toolDefinitions: [{ name: 'selected_mcp_db' }] },
    { toolRegistry: new Map([['selected_mcp_db', {}]]) },
  ])(`${mode} options only affect reachable initialized tools (%#)`, (surface) => {
    const policy = { enabled: true, mode: 'bypass' as const };
    const options = {
      selected_mcp_db: { approval_mode: 'allow' as const },
      deselected_mcp_db: { approval_mode: mode },
    };
    expect(canAgentGraphPause({ policy, agents: [{ ...surface, tool_options: options }] })).toBe(
      false,
    );
    expect(
      canAgentGraphPause({
        policy,
        agents: [
          {
            ...surface,
            tool_options: {
              ...options,
              selected_mcp_db: { approval_mode: mode },
            },
          },
        ],
      }),
    ).toBe(true);
    expect(
      canAgentGraphPause({
        policy: { ...policy, deny: ['selected_mcp_db'] },
        agents: [{ ...surface, tool_options: { selected_mcp_db: { approval_mode: mode } } }],
      }),
    ).toBe(false);
  });

  test(`${mode} inactive modes cannot borrow another agent's reachable tool`, () => {
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass' },
        agents: [
          {
            id: 'a',
            tools: ['other_mcp_db'],
            tool_options: { selected_mcp_db: { approval_mode: mode } },
          },
          {
            id: 'b',
            tools: ['selected_mcp_db'],
            tool_options: { selected_mcp_db: { approval_mode: 'allow' } },
          },
        ],
      }),
    ).toBe(false);
  });

  test(`${mode} follows verified aliases without changing saved options or overriding current entries`, () => {
    const policy = { enabled: true, mode: 'bypass' as const };
    const options = { db_query_mcp_db: { approval_mode: mode } };
    const agent = {
      tools: ['query_mcp_db'],
      tool_options: options,
      mcpToolAliases: [{ name: 'query_mcp_db', aliasName: 'db_query_mcp_db' }],
    };
    expect(canAgentGraphPause({ policy, agents: [agent] })).toBe(true);
    expect(Object.keys(options)).toEqual(['db_query_mcp_db']);
    expect(canAgentGraphPause({ policy, agents: [{ ...agent, mcpToolAliases: [] }] })).toBe(false);
    expect(
      canAgentGraphPause({
        policy,
        agents: [
          {
            ...agent,
            tool_options: {
              ...options,
              query_mcp_db: { approval_mode: 'allow' },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      canAgentGraphPause({ policy: { ...policy, deny: ['db_query_mcp_db'] }, agents: [agent] }),
    ).toBe(false);
  });

  test(`${mode} remains conservative for unresolved lazy tools but ignores known deselection`, () => {
    const policy = { enabled: true, mode: 'bypass' as const };
    const option = { query_mcp_db: { approval_mode: mode } };
    expect(
      canAgentGraphPause({
        policy,
        agents: [{ lazySubagentConfigs: [{ id: 'lazy', tool_options: option }] }],
      }),
    ).toBe(true);
    expect(
      canAgentGraphPause({
        policy,
        agents: [
          {
            lazySubagentConfigs: [
              {
                id: 'lazy',
                tools: [`${Constants.mcp_all}${Constants.mcp_delimiter}db`],
                tool_options: option,
              },
            ],
          },
        ],
      }),
    ).toBe(true);
    expect(
      canAgentGraphPause({
        policy,
        agents: [{ lazySubagentConfigs: [{ id: 'lazy', tools: [], tool_options: option }] }],
      }),
    ).toBe(false);
    expect(
      canAgentGraphPause({
        policy,
        agents: [
          { lazySubagentConfigs: [{ id: 'lazy', tools: ['other_mcp_db'], tool_options: option }] },
        ],
      }),
    ).toBe(false);
    expect(
      canAgentGraphPause({
        policy,
        agents: [
          { lazySubagentConfigs: [{ id: 'lazy', toolDefinitions: [], tool_options: option }] },
        ],
      }),
    ).toBe(false);
    expect(
      canAgentGraphPause({
        policy: { ...policy, deny: ['query_mcp_db'] },
        agents: [{ lazySubagentConfigs: [{ tool_options: option }] }],
      }),
    ).toBe(false);
  });
}

test('disabled modes, inherited options, cycles and duplicate agent IDs preserve admission defaults', () => {
  const child: ToolApprovalAdmissionAgent = {
    id: 'same',
    tools: ['selected_mcp_db'],
    tool_options: { selected_mcp_db: { approval_mode: 'ask' } },
  };
  const parent: ToolApprovalAdmissionAgent = {
    id: 'same',
    tools: ['read_file'],
    subagentAgentConfigs: [child],
  };
  Object.assign(child, { subagentAgentConfigs: [parent] });
  expect(canAgentGraphPause({ policy: { enabled: true, mode: 'bypass' }, agents: [parent] })).toBe(
    true,
  );
  expect(canAgentGraphPause({ policy: { enabled: false, mode: 'bypass' }, agents: [parent] })).toBe(
    false,
  );
  expect(
    canAgentGraphPause({
      policy: { enabled: true, mode: 'bypass' },
      agents: [{ tools: ['read_file'], tool_options: { read_file: { defer_loading: true } } }],
    }),
  ).toBe(false);
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test(`${placement} preserves private approval metadata across multiple projections`, () => {
    const source: ToolApprovalAdmissionAgent = {
      id: 'child',
      tools: ['query_mcp_db'],
      tool_options: {
        query_mcp_db: { approval_mode: 'chat' as const, approval_revision: 'revision' },
      },
    };
    const metadata = copyToolApprovalAdmissionMetadata({ id: source.id, name: 'Child' }, source);
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: source.id, configId: 'private-config' },
      metadata,
    );
    source.tool_options!.query_mcp_db.approval_mode = 'allow';
    const agents = [{ [placement]: [descriptor] }];
    const policy = { enabled: true, mode: 'bypass' as const };
    expect(canAgentGraphPause({ policy, agents })).toBe(true);
    expect(canAgentGraphPause({ policy: { ...policy, deny: ['query_mcp_db'] }, agents })).toBe(
      false,
    );
    expect(canAgentGraphPause({ policy: { ...policy, enabled: false }, agents })).toBe(false);
    expect(descriptor).not.toHaveProperty('tool_options');
    expect(descriptor).not.toHaveProperty('tools');
    expect(JSON.stringify(descriptor)).not.toContain('approval_');
    expect(Object.getOwnPropertySymbols(descriptor)).toEqual([]);
  });
}

test('private projections retain verified aliases and current-option precedence', () => {
  const source = {
    tools: ['query_mcp_db'],
    mcpToolAliases: [{ name: 'query_mcp_db', aliasName: 'db_query_mcp_db' }],
    tool_options: { db_query_mcp_db: { approval_mode: 'ask' as const } },
  };
  const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, source);
  const policy = { enabled: true, mode: 'bypass' as const };
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
    true,
  );
  const allow = copyToolApprovalAdmissionMetadata(
    { id: 'child' },
    {
      ...source,
      tool_options: {
        query_mcp_db: { approval_mode: 'allow' as const },
        db_query_mcp_db: { approval_mode: 'ask' as const },
      },
    },
  );
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [allow] }] })).toBe(false);
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(['db', 'finance_mcp_eu'])(
    `${placement} cannot treat unresolved legacy selection as a closed catalog (%s)`,
    (server) => {
      const canonical = `query${Constants.mcp_delimiter}${server}`;
      const selected = `${server}_query${Constants.mcp_delimiter}${server}`;
      const source = {
        id: 'child',
        tools: [selected],
        tool_options: { [canonical]: { approval_mode: 'chat' as const } },
      };
      const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, source);
      const policy = { enabled: true, mode: 'bypass' as const };
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [descriptor] }] })).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { ...policy, deny: [canonical] },
          agents: [{ [placement]: [descriptor] }],
        }),
      ).toBe(false);
      const collision = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { ...source, toolDefinitions: [{ name: selected }] },
      );
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [collision] }] })).toBe(false);
      const explicit = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        {
          ...source,
          tool_options: { ...source.tool_options, [selected]: { approval_mode: 'allow' as const } },
        },
      );
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [explicit] }] })).toBe(false);
    },
  );
}

const normalizedLazySelections = [
  { selected: 'db_query_mcp_DB', current: 'query_mcp_DB', raw: 'DB' },
  { selected: 'db_ops_query_mcp_db ops', current: 'query_mcp_db_ops', raw: 'db ops' },
  { selected: 'db_ops_query_mcp_db_ops', current: 'query_mcp_db ops', raw: 'db ops' },
  { selected: 'db_ops_query_mcp_db ops', current: 'query_mcp_db ops', raw: 'db ops' },
  {
    selected: 'finance_mcp_eu_get_mcp_version_mcp_Finance_mcp_EU',
    current: 'get_mcp_version_mcp_Finance_mcp_EU',
    raw: 'Finance_mcp_EU',
  },
];
for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(normalizedLazySelections)(
    `${placement} predicts runtime normalization without proving an alias ($selected)`,
    ({ selected, current, raw }) => {
      const source = {
        tools: [selected],
        tool_options: { [current]: { approval_mode: 'chat' as const } },
      };
      const metadata = copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
        rawMcpServerNames: [raw],
      });
      const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, metadata);
      const policy = { enabled: true, mode: 'bypass' as const };
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [descriptor] }] })).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { ...policy, enabled: false },
          agents: [{ [placement]: [descriptor] }],
        }),
      ).toBe(false);
      expect(descriptor).not.toHaveProperty('mcpToolAliases');
      expect(descriptor).not.toHaveProperty('tools');
      expect(source).toEqual({
        tools: [selected],
        tool_options: { [current]: { approval_mode: 'chat' } },
      });
      const closed = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { ...source, toolDefinitions: [{ name: selected }] },
        { rawMcpServerNames: [raw] },
      );
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [closed] }] })).toBe(false);
    },
  );
}

test('catalog-free stripping follows runtime reserved-name and classification protections', () => {
  for (const current of ['oauth', 'mcp_all', 'mcp_server', 'mcp_db', 'lc_transfer_to_child']) {
    const selected = `db_${current}_mcp_db`;
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      { tools: [selected], tool_options: { [`${current}_mcp_db`]: { approval_mode: 'ask' } } },
    );
    expect(
      canAgentGraphPause({
        policy: { enabled: true, mode: 'bypass' },
        agents: [{ lazySubagentConfigs: [descriptor] }],
      }),
    ).toBe(false);
  }
});

test('normalized current options win while explicit selected options and server deny remain authoritative', () => {
  const policy = { enabled: true, mode: 'bypass' as const };
  const contexts = { rawMcpServerNames: ['db ops'] };
  const scenarios: AgentToolOptions[] = [
    {
      query_mcp_db_ops: { approval_mode: 'allow' as const },
      'query_mcp_db ops': { approval_mode: 'ask' as const },
    },
    {
      'query_mcp_db ops': { approval_mode: 'ask' as const },
      query_mcp_db_ops: { approval_mode: 'allow' as const },
    },
    {
      query_mcp_db_ops: { approval_mode: 'ask' as const },
      db_ops_query_mcp_db_ops: { approval_mode: 'allow' as const },
    },
  ];
  for (const tool_options of scenarios) {
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      { tools: ['db_ops_query_mcp_db ops'], tool_options },
      contexts,
    );
    expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
      false,
    );
  }
  const descriptor = copyToolApprovalAdmissionMetadata(
    { id: 'child' },
    { tools: ['db_query_mcp_DB'], tool_options: { query_mcp_DB: { approval_mode: 'ask' } } },
  );
  for (const name of ['db_query_mcp_DB', 'query_mcp_DB']) {
    expect(
      canAgentGraphPause({
        policy: { ...policy, deny: [name] },
        agents: [{ lazySubagentConfigs: [descriptor] }],
      }),
    ).toBe(false);
  }
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(['query_mcp_db_ops', 'db_ops_query_mcp_db ops'])(
    `${placement} includes resolved skill-only tools with empty saved selection (%s)`,
    (contributed) => {
      const skillPrimes = [{ name: 'analysis', allowedTools: [contributed, contributed] }];
      const source = {
        tools: [],
        tool_options: { query_mcp_db_ops: { approval_mode: 'ask' as const } },
      };
      const metadata = copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
        skillPrimes,
        rawMcpServerNames: ['db ops'],
        toolsAvailable: true,
      });
      const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, metadata);
      skillPrimes[0].allowedTools.length = 0;
      const policy = { enabled: true, mode: 'bypass' as const };
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [descriptor] }] })).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { ...policy, deny: ['query_mcp_db_ops'] },
          agents: [{ [placement]: [descriptor] }],
        }),
      ).toBe(false);
      expect(JSON.stringify(descriptor)).not.toContain('query');
      expect(Object.keys(source.tool_options)).toEqual(['query_mcp_db_ops']);
    },
  );
}

test('skill projection preserves absent surfaces, inactive/default modes, MCP capability gates and unrelated selections', () => {
  const policy = { enabled: true, mode: 'bypass' as const };
  for (const mode of ['ask', 'chat', 'always', 'allow', undefined] as const) {
    const source = { tools: [], tool_options: { query_mcp_db: { approval_mode: mode } } };
    const project = (allowedTools: string[], toolsAvailable = true) =>
      copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
        skillPrimes: [{ name: 'analysis', allowedTools }],
        toolsAvailable,
      });
    for (const descriptor of [
      project([]),
      project(['other_mcp_db']),
      project(['query_mcp_db'], false),
    ]) {
      expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
        false,
      );
    }
    expect(
      canAgentGraphPause({
        policy,
        agents: [{ lazySubagentConfigs: [project(['query_mcp_db'])] }],
      }),
    ).toBe(mode != null && mode !== 'allow');
  }
  const unresolved = copyToolApprovalAdmissionMetadata(
    { id: 'child' },
    { tool_options: { query_mcp_db: { approval_mode: 'ask' } } },
  );
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [unresolved] }] })).toBe(
    true,
  );
});

const inverseSelections = [
  { selected: 'query_mcp_db', option: 'db_query_mcp_db', server: 'db' },
  { selected: 'query_mcp_DB', option: 'db_query_mcp_DB', server: 'DB' },
  { selected: 'query_mcp_DB', option: 'DB_query_mcp_DB', server: 'DB' },
  { selected: 'query_mcp_db ops', option: 'db_ops_query_mcp_db_ops', server: 'db ops' },
  { selected: 'query_mcp_db_ops', option: 'DB_OPS_query_mcp_db ops', server: 'db ops' },
  {
    selected: 'get_mcp_version_mcp_Finance_mcp_EU',
    option: 'finance_mcp_eu_get_mcp_version_mcp_Finance_mcp_EU',
    server: 'Finance_mcp_EU',
  },
];
for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(inverseSelections)(
    `${placement} considers inverse option spellings without assigning identity ($option)`,
    ({ selected, option, server }) => {
      const source = {
        tools: [selected],
        tool_options: { [option]: { approval_mode: 'chat' as const } },
      };
      const metadata = copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
        rawMcpServerNames: [server],
      });
      const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, metadata);
      const policy = { enabled: true, mode: 'bypass' as const };
      expect(canAgentGraphPause({ policy, agents: [{ [placement]: [descriptor] }] })).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { ...policy, enabled: false },
          agents: [{ [placement]: [descriptor] }],
        }),
      ).toBe(false);
      expect(canAgentGraphPause({ policy, agents: [descriptor] })).toBe(false);
      expect(descriptor).not.toHaveProperty('mcpToolAliases');
      expect(JSON.stringify(descriptor)).not.toContain(option);
      expect(source.tool_options[option].approval_mode).toBe('chat');
    },
  );
}

test('selected keys, closed catalogs and administrator deny win over an inverse option hint', () => {
  const policy = { enabled: true, mode: 'bypass' as const };
  for (const entry of [{ approval_mode: 'allow' as const }, { defer_loading: true }]) {
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      {
        tools: ['query_mcp_db'],
        tool_options: { db_query_mcp_db: { approval_mode: 'ask' }, query_mcp_db: entry },
      },
    );
    expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
      false,
    );
  }
  for (const name of ['query_mcp_db', 'db_query_mcp_db']) {
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      { tools: ['query_mcp_db'], tool_options: { db_query_mcp_db: { approval_mode: 'ask' } } },
    );
    expect(
      canAgentGraphPause({
        policy: { ...policy, deny: [name] },
        agents: [{ lazySubagentConfigs: [descriptor] }],
      }),
    ).toBe(false);
  }
  const closed = copyToolApprovalAdmissionMetadata(
    { id: 'child' },
    {
      tools: ['query_mcp_db'],
      toolDefinitions: [{ name: 'query_mcp_db' }],
      tool_options: { db_query_mcp_db: { approval_mode: 'ask' } },
    },
  );
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [closed] }] })).toBe(false);
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(['db', 'db ops', 'Finance_mcp_EU'])(
    `${placement} wildcard modes are scoped to the exact selected server (%s)`,
    (server) => {
      const normalized = server.replace(/ /g, '_');
      const marker = `${Constants.mcp_all}${Constants.mcp_delimiter}${server}`;
      const project = (tool_options: AgentToolOptions) =>
        copyToolApprovalAdmissionMetadata(
          { id: 'child' },
          { tools: [marker], tool_options },
          { rawMcpServerNames: [server, 'other', `other_mcp_${normalized}`] },
        );
      const policy = { enabled: true, mode: 'bypass' as const };
      for (const other of [
        'read_mcp_other',
        `read_mcp_other_mcp_${normalized}`,
        `read_mcp_not${normalized}`,
      ]) {
        const descriptor = project({ [other]: { approval_mode: 'ask' } });
        expect(canAgentGraphPause({ policy, agents: [{ [placement]: [descriptor] }] })).toBe(false);
      }
      for (const suffix of [server, normalized]) {
        const name = `get_mcp_version_mcp_${suffix}`;
        const descriptor = project({ [name]: { approval_mode: 'always' } });
        expect(canAgentGraphPause({ policy, agents: [{ [placement]: [descriptor] }] })).toBe(true);
        expect(
          canAgentGraphPause({
            policy: { ...policy, deny: ['get_mcp_version_mcp_*'] },
            agents: [{ [placement]: [descriptor] }],
          }),
        ).toBe(false);
        expect(descriptor).not.toHaveProperty('rawMcpServerNames');
      }
    },
  );
}

test('wildcards preserve raw direct-first collisions, distinct casing and genuinely unknown surfaces', () => {
  const marker = `${Constants.mcp_all}${Constants.mcp_delimiter}`;
  const policy = { enabled: true, mode: 'bypass' as const };
  const project = (
    tools: string[] | undefined,
    tool_options: AgentToolOptions,
    rawMcpServerNames: string[] = [],
  ) =>
    copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      { tools, tool_options },
      { rawMcpServerNames },
    );
  for (const descriptor of [
    project([marker + 'db'], { read_mcp_DB: { approval_mode: 'ask' } }, ['db', 'DB']),
    project([marker + 'db_ops'], { 'read_mcp_db ops': { approval_mode: 'ask' } }, [
      'db ops',
      'db_ops',
    ]),
    project([marker + 'db'], { read_mcp_other: { approval_mode: 'allow' } }),
    project([], { read_mcp_other: { approval_mode: 'ask' } }),
  ])
    expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
      false,
    );
  const unknown = project(undefined, { read_mcp_other: { approval_mode: 'ask' } });
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [unknown] }] })).toBe(true);
  const selected = project(
    [marker + 'db', marker + 'other'],
    { read_mcp_other: { approval_mode: 'ask' } },
    ['db', 'other'],
  );
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [selected] }] })).toBe(true);
});

test('a skill-contributed current selection retains inverse review options privately', () => {
  const source = {
    tools: [],
    tool_options: { db_query_mcp_db: { approval_mode: 'ask' as const } },
  };
  const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
    skillPrimes: [{ name: 'analysis', allowedTools: ['query_mcp_db'] }],
    toolsAvailable: true,
    rawMcpServerNames: ['db'],
  });
  expect(
    canAgentGraphPause({
      policy: { enabled: true, mode: 'bypass' },
      agents: [{ lazySubagentConfigs: [descriptor] }],
    }),
  ).toBe(true);
  expect(source.tools).toEqual([]);
});

for (const tools of [['query_mcp_db'], [`${Constants.mcp_all}${Constants.mcp_delimiter}db`]]) {
  test.each(['ask', 'chat', 'always', 'allow', undefined] as const)(
    `unresolved admission matches actual stripped catalog loading for ${tools[0]} mode=%s`,
    async (mode) => {
      const option = 'db_query_mcp_db';
      const options: AgentToolOptions = { [option]: { approval_mode: mode } };
      const descriptor = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { tools, tool_options: options },
        { rawMcpServerNames: ['db', 'other'] },
      );
      const catalog = formatMCPServerTools('db', [
        { name: 'db_query', inputSchema: { type: 'object', properties: {} } },
      ]);
      const result = await loadToolDefinitions(
        {
          userId: 'user',
          agentId: 'child',
          tools,
          toolOptions: { ...options },
          mcpServerNames: ['db', 'other'],
          rawServerNames: ['db', 'other'],
        },
        { getOrFetchMCPServerTools: async () => catalog, isBuiltInTool: () => false },
      );
      expect(result.mcpToolAliases).toContainEqual({ name: 'query_mcp_db', aliasName: option });
      const policy = { enabled: true, mode: 'bypass' as const };
      const actual = canAgentGraphPause({
        policy,
        agents: [
          {
            id: 'child',
            tool_options: options,
            toolDefinitions: result.toolDefinitions,
            mcpToolAliases: result.mcpToolAliases,
          },
        ],
      });
      expect(actual).toBe(mode != null && mode !== 'allow');
      expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
        actual,
      );
    },
  );
}

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  for (const mode of ['ask', 'chat', 'always'] as const) {
    test.each([
      { tools: undefined, options: 'query_mcp_db' },
      { tools: ['query_mcp_db'], options: 'query_mcp_db' },
      { tools: ['query_mcp_db'], options: 'db_query_mcp_db' },
      { tools: ['db_query_mcp_db'], options: 'query_mcp_db' },
      { tools: [`${Constants.mcp_all}${Constants.mcp_delimiter}db`], options: 'query_mcp_db' },
      { tools: ['db_ops_query_mcp_db ops'], options: 'query_mcp_db_ops' },
    ])(
      `${placement} omits disabled saved MCP selections in ${mode}: $options / $tools`,
      ({ tools, options }) => {
        const source = { tools, tool_options: { [options]: { approval_mode: mode } } };
        const project = (toolsAvailable: boolean) => {
          const metadata = copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
            toolsAvailable,
            rawMcpServerNames: ['db', 'db ops'],
            skillPrimes: [{ name: 'analysis', allowedTools: ['query_mcp_db'] }],
          });
          return copyToolApprovalAdmissionMetadata({ id: 'child' }, metadata);
        };
        const policy = { enabled: true, mode: 'bypass' as const };
        expect(canAgentGraphPause({ policy, agents: [{ [placement]: [project(false)] }] })).toBe(
          false,
        );
        expect(canAgentGraphPause({ policy, agents: [{ [placement]: [project(true)] }] })).toBe(
          true,
        );
        expect(source.tool_options[options].approval_mode).toBe(mode);
        expect(project(false)).not.toHaveProperty('tool_options');
      },
    );
  }
}

test('disabled MCP capability preserves independently enabled non-MCP review and unknown surfaces', () => {
  const policy = { enabled: true, mode: 'bypass' as const };
  for (const tools of [undefined, ['query_mcp_db', 'read_file']]) {
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      {
        tools,
        tool_options: {
          query_mcp_db: { approval_mode: 'ask' },
          read_file: { approval_mode: 'chat' },
        },
      },
      {
        toolsAvailable: false,
        skillPrimes: [{ name: 'analysis', allowedTools: ['query_mcp_db', 'read_file'] }],
      },
    );
    expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
      true,
    );
    expect(
      canAgentGraphPause({
        policy: { ...policy, deny: ['read_file'] },
        agents: [{ lazySubagentConfigs: [descriptor] }],
      }),
    ).toBe(false);
  }
});

test('MCP capability filtering keeps action-classified keys with MCP text under their independent gate', () => {
  const action = 'query_mcp_docs_action_service';
  const mcp = 'query_action_method_mcp_service';
  const descriptor = copyToolApprovalAdmissionMetadata(
    { id: 'child' },
    {
      tools: [action, mcp],
      tool_options: { [action]: { approval_mode: 'ask' }, [mcp]: { approval_mode: 'chat' } },
    },
    { toolsAvailable: false },
  );
  const policy = { enabled: true, mode: 'bypass' as const };
  expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
    true,
  );
  expect(
    canAgentGraphPause({
      policy: { ...policy, deny: [action] },
      agents: [{ lazySubagentConfigs: [descriptor] }],
    }),
  ).toBe(false);
});

for (const mode of ['ask', 'chat', 'always'] as const) {
  test.each(['selected', 'inverse', 'legacy', 'wildcard', 'unknown'] as const)(
    `${mode} agent modes cannot override dontAsk fallback in %s admission`,
    async (surface) => {
      let tools: string[] | undefined = ['query_mcp_db'];
      let option = 'query_mcp_db';
      if (surface === 'inverse') option = 'db_query_mcp_db';
      if (surface === 'legacy') tools = ['db_query_mcp_db'];
      if (surface === 'wildcard') tools = [`${Constants.mcp_all}${Constants.mcp_delimiter}db`];
      if (surface === 'unknown') tools = undefined;
      const descriptor = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { tools, tool_options: { [option]: { approval_mode: mode } } },
        { rawMcpServerNames: ['db'] },
      );
      const policy = { enabled: true, mode: 'dontAsk' as const, allow: ['safe_mcp_other'] };
      const agents = [{ tools: ['safe_mcp_other'], lazySubagentConfigs: [descriptor] }];
      expect(canAgentGraphPause({ policy, agents })).toBe(false);
      const baseline = await createToolPolicyHook(mapToolApprovalPolicy(policy)!)(
        {
          hook_event_name: 'PreToolUse',
          runId: 'test',
          toolName: 'query_mcp_db',
          toolUseId: 'call',
          toolInput: {},
        },
        new AbortController().signal,
      );
      expect(baseline.decision).toBe('deny');
      for (const exception of ['allow', 'ask'] as const) {
        const allowed = { ...policy, [exception]: ['query*_mcp_db', 'db_query_mcp_db'] };
        expect(canAgentGraphPause({ policy: allowed, agents })).toBe(true);
        expect(canAgentGraphPause({ policy: { ...allowed, deny: ['*'] }, agents })).toBe(false);
      }
    },
  );
}

test('verified alias and conversation allows are evaluated before fallback-denied review modes', () => {
  const policy = {
    enabled: true,
    mode: 'dontAsk' as const,
    allowAlways: true,
    allow: ['safe_mcp_db'],
  };
  const agent = {
    tools: ['query_mcp_db', 'safe_mcp_db'],
    tool_options: { query_mcp_db: { approval_mode: 'chat' as const } },
    mcpToolAliases: [{ name: 'query_mcp_db', aliasName: 'db_query_mcp_db' }],
  };
  expect(canAgentGraphPause({ policy, agents: [agent] })).toBe(false);
  expect(
    canAgentGraphPause({ policy: { ...policy, allow: ['db_query_mcp_db'] }, agents: [agent] }),
  ).toBe(true);
  expect(
    canAgentGraphPause({ policy, agents: [agent], toolApprovalAllows: ['query_mcp_db'] }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { ...policy, deny: ['db_query_mcp_db'] },
      agents: [agent],
      toolApprovalAllows: ['query_mcp_db'],
    }),
  ).toBe(false);
});

test('unbounded lazy hook predictions intersect literal dontAsk exceptions and static denial', () => {
  const agents = [
    { id: 'root', tools: ['read_file'], subagentGraphMemberMetadata: [{ id: 'child' }] },
  ];
  const hook = {
    hook: askHook,
    matcher: '^(?:bash_tool|create_file)$',
    agentIds: new Set(['child']),
  };
  const policy = { enabled: true, mode: 'dontAsk' as const, allow: ['read_file'] };
  expect(canAgentGraphPause({ policy, agents, resolvedProgrammaticHooks: [hook] })).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['read_file', 'bash_tool'] },
      agents,
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(true);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['read_file', 'bash_tool'], deny: ['bash_tool'] },
      agents,
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { enabled: true, mode: 'dontAsk' },
      agents,
      resolvedProgrammaticHooks: [{ hook: askHook }],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['write_*'] },
      agents,
      resolvedProgrammaticHooks: [{ hook: askHook }],
    }),
  ).toBe(true);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['write_*'], deny: ['*'] },
      agents,
      resolvedProgrammaticHooks: [{ hook: askHook }],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy,
      agents,
      resolvedProgrammaticHooks: [{ ...hook, toolNames: ['bash_tool', 'create_file'] }],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['bash_*'] },
      agents,
      resolvedProgrammaticHooks: [{ ...hook, toolNames: ['bash_tool'] }],
    }),
  ).toBe(true);
});

test('lazy plugin prediction uses eligible literal exceptions instead of denied hook presence', () => {
  const agents = [{ tools: ['read_file'], subagentGraphMemberMetadata: [{ id: 'child' }] }];
  const source = pluginSource((names) => names == null || names.includes('bash_tool'));
  const policy = { enabled: true, mode: 'dontAsk' as const, allow: ['read_file'] };
  expect(canAgentGraphPause({ policy, agents, pluginHookSource: source })).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['read_file', 'bash_tool'] },
      agents,
      pluginHookSource: source,
    }),
  ).toBe(true);
  expect(
    canAgentGraphPause({
      policy: { ...policy, allow: ['read_file', 'bash_tool'], deny: ['bash_tool'] },
      agents,
      pluginHookSource: source,
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { enabled: true, mode: 'dontAsk' },
      agents,
      pluginHookSource: source,
    }),
  ).toBe(false);
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each([
    {
      selected: 'db_query_mcp_db',
      permitted: 'query_mcp_db',
      matched: 'db_query_mcp_db',
      server: 'db',
    },
    {
      selected: 'query_mcp_db',
      permitted: 'query_mcp_db',
      matched: 'db_query_mcp_db',
      server: 'db',
    },
    {
      selected: 'query_mcp_DB',
      permitted: 'query_mcp_DB',
      matched: 'db_query_mcp_DB',
      server: 'DB',
    },
    {
      selected: 'db_ops_query_mcp_db ops',
      permitted: 'query_mcp_db_ops',
      matched: 'db_ops_query_mcp_db_ops',
      server: 'db ops',
    },
    {
      selected: 'get_mcp_version_mcp_db',
      permitted: 'get_mcp_version_mcp_db',
      matched: 'db_get_mcp_version_mcp_db',
      server: 'db',
    },
  ])(
    `${placement} preserves possible lazy alias hook scope without assigning identity ($selected)`,
    ({ selected, permitted, matched, server }) => {
      const child = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { tools: [selected] },
        { rawMcpServerNames: [server] },
      );
      const agents = [{ id: 'root', tools: ['subagent'], [placement]: [child] }];
      const policy = { enabled: true, mode: 'dontAsk' as const, allow: [permitted, 'subagent'] };
      const hook = { hook: askHook, matcher: `^${matched}$`, agentIds: new Set(['child']) };
      expect(canAgentGraphPause({ policy, agents, resolvedProgrammaticHooks: [hook] })).toBe(true);
      expect(
        canAgentGraphPause({
          policy,
          agents,
          resolvedProgrammaticHooks: [{ ...hook, toolNames: [matched] }],
        }),
      ).toBe(true);
      expect(
        canAgentGraphPause({
          policy,
          agents,
          pluginHookSource: pluginSource((names) => names == null || names.includes(matched)),
        }),
      ).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { ...policy, deny: ['*_mcp_*'] },
          agents,
          resolvedProgrammaticHooks: [hook],
        }),
      ).toBe(false);
      expect(
        canAgentGraphPause({
          policy: { ...policy, allow: ['subagent'] },
          agents,
          resolvedProgrammaticHooks: [hook],
        }),
      ).toBe(false);
      expect(
        canAgentGraphPause({
          policy,
          agents,
          resolvedProgrammaticHooks: [{ ...hook, agentIds: new Set(['other']) }],
        }),
      ).toBe(false);
      expect(child).not.toHaveProperty('mcpToolAliases');
      expect(child).not.toHaveProperty('tools');
    },
  );
}

test.each(['query_mcp_db', 'db_query_mcp_db', `${Constants.mcp_all}${Constants.mcp_delimiter}db`])(
  'lazy hook admission matches the actual catalog alias for %s',
  async (selected) => {
    const policy = { enabled: true, mode: 'dontAsk' as const, allow: ['query_mcp_db', 'subagent'] };
    const hook = { hook: askHook, matcher: '^db_query_mcp_db$', agentIds: new Set(['child']) };
    const catalog = formatMCPServerTools('db', [
      { name: 'db_query', inputSchema: { type: 'object', properties: {} } },
    ]);
    const loaded = await loadToolDefinitions(
      {
        userId: 'user',
        agentId: 'child',
        tools: [selected],
        rawServerNames: ['db'],
        mcpServerNames: ['db'],
      },
      { getOrFetchMCPServerTools: async () => catalog, isBuiltInTool: () => false },
    );
    const resolved = {
      id: 'child',
      toolDefinitions: loaded.toolDefinitions,
      mcpToolAliases: loaded.mcpToolAliases,
    };
    expect(
      canAgentGraphPause({ policy, agents: [resolved], resolvedProgrammaticHooks: [hook] }),
    ).toBe(true);
    const descriptor = copyToolApprovalAdmissionMetadata(
      { id: 'child' },
      { tools: [selected] },
      { rawMcpServerNames: ['db'] },
    );
    expect(
      canAgentGraphPause({
        policy,
        agents: [{ tools: ['subagent'], lazySubagentConfigs: [descriptor] }],
        resolvedProgrammaticHooks: [hook],
      }),
    ).toBe(true);
  },
);

test('lazy alias predictions preserve direct-name denial, closed catalogs and wildcard exact-server boundaries', () => {
  const policy = { enabled: true, mode: 'dontAsk' as const, allow: ['query_mcp_db', 'subagent'] };
  const hook = { hook: askHook, matcher: '^db_query_mcp_db$', agentIds: new Set(['child']) };
  const lazy = (source: ToolApprovalAdmissionAgent) => [
    {
      tools: ['subagent'],
      lazySubagentConfigs: [
        copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
          rawMcpServerNames: ['db', 'other', 'other_mcp_db'],
        }),
      ],
    },
  ];
  expect(
    canAgentGraphPause({
      policy,
      agents: lazy({ tools: ['query_mcp_db'], toolDefinitions: [{ name: 'query_mcp_db' }] }),
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy,
      agents: lazy({ tools: [`${Constants.mcp_all}${Constants.mcp_delimiter}other`] }),
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy,
      agents: lazy({ tools: ['read_mcp_other'] }),
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy: { ...policy, deny: ['db_query_mcp_db'] },
      agents: lazy({ tools: ['db_query_mcp_db'] }),
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
  const currentHook = { ...hook, matcher: '^query_mcp_db$' };
  expect(
    canAgentGraphPause({
      policy: { ...policy, deny: ['db_query_mcp_db'] },
      agents: lazy({ tools: ['query_mcp_db'] }),
      resolvedProgrammaticHooks: [currentHook],
    }),
  ).toBe(true);
  expect(
    canAgentGraphPause({ policy, agents: lazy({ tools: [] }), resolvedProgrammaticHooks: [hook] }),
  ).toBe(false);
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(['db', 'Db', 'dB', 'DB'])(
    `${placement} case-variant hook admission matches actual catalog stripping (%s)`,
    async (prefix) => {
      const policy = {
        enabled: true,
        mode: 'dontAsk' as const,
        allow: ['query_mcp_db', 'subagent'],
      };
      const upstream = `${prefix}_query`;
      const legacy = `${upstream}_mcp_db`;
      const hook = { hook: askHook, matcher: `^${legacy}$`, agentIds: new Set(['child']) };
      const catalog = formatMCPServerTools('db', [
        { name: upstream, inputSchema: { type: 'object', properties: {} } },
      ]);
      const loaded = await loadToolDefinitions(
        {
          userId: 'user',
          agentId: 'child',
          tools: ['query_mcp_db'],
          rawServerNames: ['db'],
          mcpServerNames: ['db'],
        },
        { getOrFetchMCPServerTools: async () => catalog, isBuiltInTool: () => false },
      );
      expect(loaded.mcpToolAliases).toContainEqual({ name: 'query_mcp_db', aliasName: legacy });
      const resolved = {
        id: 'child',
        toolDefinitions: loaded.toolDefinitions,
        mcpToolAliases: loaded.mcpToolAliases,
      };
      expect(
        canAgentGraphPause({ policy, agents: [resolved], resolvedProgrammaticHooks: [hook] }),
      ).toBe(true);
      const descriptor = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { tools: ['query_mcp_db'] },
        { rawMcpServerNames: ['db', 'DB'] },
      );
      const agents = [{ tools: ['subagent'], [placement]: [descriptor] }];
      expect(canAgentGraphPause({ policy, agents, resolvedProgrammaticHooks: [hook] })).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { ...policy, deny: [legacy] },
          agents,
          resolvedProgrammaticHooks: [hook],
        }),
      ).toBe(false);
      expect(
        canAgentGraphPause({
          policy,
          agents,
          resolvedProgrammaticHooks: [{ ...hook, matcher: `^${upstream}_mcp_DB$` }],
        }),
      ).toBe(false);
      expect(
        canAgentGraphPause({
          policy: { ...policy, allow: ['subagent'] },
          agents,
          resolvedProgrammaticHooks: [hook],
        }),
      ).toBe(false);
      expect(descriptor).not.toHaveProperty('mcpToolAliases');
      expect(hook.hook).not.toHaveProperty('mock');
    },
  );
}

test('nonliteral case-variant hook matchers remain conservative only on eligible unresolved MCP selections', () => {
  const policy = { enabled: true, mode: 'dontAsk' as const, allow: ['query_mcp_db', 'subagent'] };
  const hook = { hook: askHook, matcher: '^(?:D[Bb]_query_mcp_db)$', agentIds: new Set(['child']) };
  const agents = [
    {
      tools: ['subagent'],
      lazySubagentConfigs: [
        copyToolApprovalAdmissionMetadata(
          { id: 'child' },
          { tools: ['query_mcp_db'] },
          { rawMcpServerNames: ['db'] },
        ),
      ],
    },
  ];
  expect(canAgentGraphPause({ policy, agents, resolvedProgrammaticHooks: [hook] })).toBe(true);
  expect(
    canAgentGraphPause({
      policy: { ...policy, deny: ['*_mcp_*'] },
      agents,
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
  // An invalid matcher fails closed and guards every tool, so it can pause eligible calls.
  expect(
    canAgentGraphPause({ policy, agents, resolvedProgrammaticHooks: [{ ...hook, matcher: '[' }] }),
  ).toBe(true);
  expect(
    canAgentGraphPause({
      policy,
      agents,
      resolvedProgrammaticHooks: [{ ...hook, toolNames: ['D_query_mcp_other'] }],
    }),
  ).toBe(false);
  expect(
    canAgentGraphPause({
      policy,
      agents,
      resolvedProgrammaticHooks: [{ ...hook, matcher: '^(?:DB_query_mcp_db|read_mcp_other)$' }],
    }),
  ).toBe(true);
  expect(
    canAgentGraphPause({
      policy,
      agents,
      pluginHookSource: pluginSource((names) => names == null || names.includes('dB_query_mcp_db')),
    }),
  ).toBe(true);
});

test('long mixed-case upstream prefixes use actual literal matcher spellings without exponential enumeration', () => {
  const server = 'long_server_name_with_many_letters';
  const legacy = 'LoNg_SeRvEr_NaMe_WiTh_MaNy_LeTtErS_query_mcp_' + server;
  const current = 'query_mcp_' + server;
  const descriptor = copyToolApprovalAdmissionMetadata(
    { id: 'child' },
    { tools: [current] },
    { rawMcpServerNames: [server] },
  );
  const agents = [{ tools: ['subagent'], lazySubagentConfigs: [descriptor] }];
  const policy = { enabled: true, mode: 'dontAsk' as const, allow: [current, 'subagent'] };
  const hook = { hook: askHook, matcher: `^${legacy}$`, agentIds: new Set(['child']) };
  expect(canAgentGraphPause({ policy, agents, resolvedProgrammaticHooks: [hook] })).toBe(true);
  expect(
    canAgentGraphPause({
      policy: { ...policy, deny: [legacy] },
      agents,
      resolvedProgrammaticHooks: [hook],
    }),
  ).toBe(false);
});

describe('bounded approval admission', () => {
  const policy = { enabled: true, mode: 'bypass' as const };
  const oversized = { ['q' + '_mcp_z'.repeat(4000)]: { approval_mode: 'ask' as const } };

  test.each(['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const)(
    '%s skips unrelated options for an explicitly empty surface',
    (placement) => {
      const stringify = jest.spyOn(JSON, 'stringify');
      expect(
        canAgentGraphPause({
          policy,
          agents: [{ [placement]: [{ tools: [], tool_options: oversized }] }],
        }),
      ).toBe(false);
      expect(stringify).not.toHaveBeenCalled();
    },
  );

  test.each([undefined, ['other_mcp_unknown'], ['mcp_all_mcp_unknown']])(
    'rejects oversized legacy options before expansion with tools=%j',
    (tools) => {
      const stringify = jest.spyOn(JSON, 'stringify');
      expect(() =>
        canAgentGraphPause({
          policy,
          agents: [{ lazySubagentConfigs: [{ tools, tool_options: oversized }] }],
        }),
      ).toThrow(RangeError);
      expect(stringify).not.toHaveBeenCalled();
    },
  );

  test('rejects oversized legacy records before normalizing or copying metadata', () => {
    for (const tool_options of [
      oversized,
      Object.fromEntries(
        Array.from({ length: MAX_TOOL_OPTION_ENTRIES + 1 }, (_, i) => [
          `${i}`,
          { approval_mode: 'ask' as const },
        ]),
      ),
      Object.fromEntries(
        Array.from({ length: 129 }, (_, i) => [
          `${i}`.padEnd(256, 'é'),
          { approval_mode: 'ask' as const },
        ]),
      ),
    ]) {
      expect(() => copyToolApprovalAdmissionMetadata({}, { tools: [], tool_options })).toThrow(
        RangeError,
      );
      expect(() =>
        canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [{ tool_options }] }] }),
      ).toThrow(RangeError);
    }
  });

  test.each([
    { definitionsOnly: false, count: 513, nameLength: 0 },
    { definitionsOnly: true, count: 513, nameLength: 0 },
    { definitionsOnly: false, count: 64, nameLength: 512 },
    { definitionsOnly: true, count: 64, nameLength: 512 },
  ])(
    'applies authoring limits before aliases (definitionsOnly=$definitionsOnly count=$count nameLength=$nameLength)',
    async ({ definitionsOnly, count, nameLength }) => {
      const names = Array.from({ length: count }, (_, i) => `read_${i}`.padEnd(nameLength, 'x'));
      const tool_options = agentUpdateSchema.parse({
        tool_options: Object.fromEntries(
          names.map((name) => [`db_${name}_mcp_db`, { approval_mode: 'ask' }]),
        ),
      }).tool_options!;
      const result = await buildToolClassification({
        userId: 'user',
        agentId: 'child',
        definitionsOnly,
        agentToolOptions: tool_options,
        loadedTools: names.map((name) => ({
          name: `${name}_mcp_db`,
          mcp: true,
          mcpRawServerName: 'db',
          mcpServerToolName: `db_${name}`,
          mcpJsonSchema: { type: 'object', properties: {} },
        })) as unknown as GenericTool[],
      });
      expect(Object.keys(tool_options)).toHaveLength(count * 2);
      const agent = {
        tools: ['mcp_all_mcp_db'],
        tool_options,
        toolRegistry: result.toolRegistry,
        toolDefinitions: result.toolDefinitions,
        mcpToolAliases: result.mcpToolAliases,
      };
      expect(canAgentGraphPause({ policy, agents: [agent] })).toBe(true);
      expect(canAgentGraphPause({ policy: { ...policy, deny: ['*'] }, agents: [agent] })).toBe(
        false,
      );
      const projected = copyToolApprovalAdmissionMetadata({ id: 'child' }, agent);
      expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [projected] }] })).toBe(
        true,
      );
      // Provenance belongs to the trusted enrichment, not arbitrary over-limit records.
      expect(() =>
        canAgentGraphPause({
          policy,
          agents: [{ ...agent, tool_options: { ...tool_options } }],
        }),
      ).toThrow(RangeError);
    },
  );

  test.each([
    { count: 1023, keyLength: 64, selected: 'web_search' },
    { count: 1023, keyLength: 64, selected: 'mcp' },
    { count: 1, keyLength: 1024, selected: 'mcp' },
  ])(
    'retains authored limits and normalized review entries (count=$count keyLength=$keyLength selected=$selected)',
    ({ count, keyLength, selected }) => {
      const names = Array.from(
        { length: count },
        (_, i) => `${`${i}`.padEnd(keyLength - 6, 'q')}_mcp_!`,
      );
      const tool_options = agentUpdateSchema.parse({
        tool_options: Object.fromEntries([
          ...names.map((name) => [name, { approval_mode: 'ask' }]),
          ['web_search', { approval_mode: 'ask' }],
        ]),
      }).tool_options!;
      const normalized = normalizeAgentToolKeys({
        tools: [selected === 'mcp' ? names[0] : selected],
        toolOptions: tool_options,
        rawServerNames: ['!'],
      });
      const name = normalized.tools![0];
      expect(normalized.toolOptions![name]?.approval_mode).toBe('ask');
      // Re-submitting generated keys is still an untrusted write and must meet authoring limits.
      expect(agentUpdateSchema.safeParse({ tool_options: normalized.toolOptions }).success).toBe(
        false,
      );
      const agent = { tools: normalized.tools, tool_options: normalized.toolOptions };
      expect(canAgentGraphPause({ policy, agents: [agent] })).toBe(true);
      const projected = copyToolApprovalAdmissionMetadata({ id: 'child' }, agent, {
        rawMcpServerNames: ['!'],
      });
      const copied = copyToolApprovalAdmissionMetadata({ id: 'child' }, projected);
      for (const descriptor of [projected, copied]) {
        expect(
          canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] }),
        ).toBe(true);
        expect(
          canAgentGraphPause({
            policy: { ...policy, deny: ['*'] },
            agents: [{ lazySubagentConfigs: [descriptor] }],
          }),
        ).toBe(false);
      }
      expect(() =>
        canAgentGraphPause({
          policy,
          agents: [{ ...agent, tool_options: { ...normalized.toolOptions } }],
        }),
      ).toThrow(RangeError);
      expect(Object.keys(tool_options)).toEqual([...names, 'web_search']);
    },
  );

  test('keeps effective entries and source limits across aliasing, normalization, and projection', () => {
    const names = Array.from({ length: 513 }, (_, i) => `read_${i}`);
    const options = agentUpdateSchema.parse({
      tool_options: {
        ...Object.fromEntries(names.map((name) => [`db_${name}_mcp_db`, { approval_mode: 'ask' }])),
        query_mcp_server_33: { approval_mode: 'allow' },
        'query_mcp_!': { approval_mode: 'ask' },
      },
    }).tool_options!;
    const aliases = names.map((name) => ({
      name: `${name}_mcp_db`,
      aliasName: `db_${name}_mcp_db`,
    }));
    aliasMCPToolOptions(aliases, options);
    expect(Object.keys(options).length).toBeGreaterThan(MAX_TOOL_OPTION_ENTRIES);
    const normalized = normalizeAgentToolKeys({
      tools: ['read_0_mcp_db'],
      toolOptions: options,
      rawServerNames: ['!', 'db'],
    });
    expect(normalized.toolOptions!.query_mcp_server_33.approval_mode).toBe('allow');
    const source = {
      tools: normalized.tools,
      tool_options: normalized.toolOptions,
      mcpToolAliases: aliases,
    };
    const descriptor = copyToolApprovalAdmissionMetadata({ id: 'child' }, source, {
      rawMcpServerNames: ['!', 'db'],
    });
    expect(canAgentGraphPause({ policy, agents: [source] })).toBe(true);
    expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] })).toBe(
      true,
    );
    for (const tools of [['query_mcp_server_33'], ['query_mcp_!']]) {
      const current = copyToolApprovalAdmissionMetadata(
        { id: 'child' },
        { ...source, tools },
        { rawMcpServerNames: ['!', 'db'] },
      );
      expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [current] }] })).toBe(
        false,
      );
    }
  });

  test('normalization cannot make oversized authored options trusted', () => {
    for (const toolOptions of [
      oversized,
      Object.fromEntries(
        Array.from({ length: MAX_TOOL_OPTION_ENTRIES + 1 }, (_, i) => [
          `query_${i}_mcp_!`,
          { approval_mode: 'ask' as const },
        ]),
      ),
      Object.fromEntries(
        Array.from({ length: 129 }, (_, i) => [
          `${i}`.padEnd(256, 'é') + '_mcp_!',
          { approval_mode: 'ask' as const },
        ]),
      ),
    ]) {
      expect(() =>
        normalizeAgentToolKeys({ tools: [], toolOptions, rawServerNames: ['!'] }),
      ).toThrow(RangeError);
    }
  });

  test('rejects oversized persisted options before any runtime alias is added', () => {
    for (const tool_options of [
      { query_mcp_db: { approval_mode: 'ask' as const }, ...oversized },
      Object.fromEntries(
        Array.from({ length: MAX_TOOL_OPTION_ENTRIES + 1 }, (_, i) => [
          `query_${i}_mcp_db`,
          { approval_mode: 'ask' as const },
        ]),
      ),
    ]) {
      const before = { ...tool_options };
      const aliasName = Object.keys(tool_options)[0];
      expect(() => aliasMCPToolOptions([{ name: 'new_mcp_db', aliasName }], tool_options)).toThrow(
        RangeError,
      );
      expect(tool_options).toEqual(before);
    }
  });

  test('bounds aggregate serialized expansion for otherwise valid delimiter-rich keys', () => {
    const key = 'q' + '_mcp_z'.repeat(80);
    const tool_options = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`${i}_${key}`, { approval_mode: 'ask' as const }]),
    );
    expect(
      Object.keys(tool_options).reduce((sum, name) => sum + Buffer.byteLength(name), 0),
    ).toBeLessThan(MAX_TOOL_OPTION_KEY_BYTES);
    const stringify = JSON.stringify;
    let serializedBytes = 0;
    jest.spyOn(JSON, 'stringify').mockImplementation((value) => {
      const result = stringify(value);
      serializedBytes += result?.length ?? 0;
      return result;
    });
    const descriptor = copyToolApprovalAdmissionMetadata(
      {},
      { tools: ['other_mcp_unknown'], tool_options },
    );
    expect(() =>
      canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [descriptor] }] }),
    ).toThrow('safety work limit');
    expect(serializedBytes).toBeGreaterThan(0);
    expect(serializedBytes).toBeLessThan(2 * 1024 * 1024);
  });

  test('shares the expansion budget across lazy children, not per option or agent', () => {
    const name = 'q' + '_mcp_z'.repeat(80);
    const child = {
      tools: ['other_mcp_unknown'],
      tool_options: { [name]: { approval_mode: 'ask' as const } },
    };
    expect(canAgentGraphPause({ policy, agents: [{ lazySubagentConfigs: [child] }] })).toBe(false);
    expect(() =>
      canAgentGraphPause({
        policy,
        agents: [{ lazySubagentConfigs: Array.from({ length: 40 }, () => ({ ...child })) }],
      }),
    ).toThrow('safety work limit');
  });

  test('bounds delimiter expansion in unresolved hook spellings too', () => {
    const name = 'q' + '_mcp_z'.repeat(4000);
    expect(() =>
      canAgentGraphPause({
        policy,
        agents: [{ lazySubagentConfigs: [{}] }],
        resolvedProgrammaticHooks: [{ hook: askHook, toolNames: [name] }],
      }),
    ).toThrow('safety work limit');
  });
});

describe('resolveScheduledPause', () => {
  const saver = jest.fn(async () => ({}));
  let warn: jest.SpyInstance;
  beforeEach(() => {
    saver.mockClear();
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
  });
  afterEach(() => warn.mockRestore());

  it('keeps the wiring of a run that is not scheduled, whatever the deployment has', async () => {
    await expect(
      resolveScheduledPause({
        scheduled: false,
        canPause: true,
        sharedStore: false,
        getCheckpointer: async () => null,
      }),
    ).resolves.toEqual({ capable: true, prunes: true });
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the wiring of a scheduled run that cannot pause, without asking for a checkpointer', async () => {
    await expect(
      resolveScheduledPause({
        scheduled: true,
        canPause: false,
        sharedStore: false,
        getCheckpointer: saver,
      }),
    ).resolves.toEqual({ capable: true, prunes: true });
    expect(saver).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('starts a scheduled run that could pause without the wiring where there is no shared store, and says so', async () => {
    await expect(
      resolveScheduledPause({
        scheduled: true,
        canPause: true,
        sharedStore: false,
        getCheckpointer: saver,
        conversationId: 'run-1',
      }),
    ).resolves.toEqual({ capable: false, prunes: true, missing: 'shared_store' });
    expect(saver).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('run-1');
    expect(warn.mock.calls[0][0]).toContain('shared_store');
  });

  it('starts it without the wiring where there is no durable checkpointer, and prunes nothing', async () => {
    await expect(
      resolveScheduledPause({
        scheduled: true,
        canPause: true,
        sharedStore: true,
        getCheckpointer: async () => null,
      }),
    ).resolves.toEqual({ capable: false, prunes: false, missing: 'durable_checkpointer' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps the wiring where the deployment can hold the pause', async () => {
    await expect(
      resolveScheduledPause({
        scheduled: true,
        canPause: true,
        sharedStore: true,
        getCheckpointer: saver,
      }),
    ).resolves.toEqual({ capable: true, prunes: true });
    expect(warn).not.toHaveBeenCalled();
  });
});
