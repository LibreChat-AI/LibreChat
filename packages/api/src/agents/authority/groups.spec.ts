import {
  Constants,
  mcpToolItem,
  Permissions,
  PermissionTypes,
  confirmRunGrantSchema,
} from 'librechat-data-provider';
import type { AgentGraphNode, IUser } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import { createServerToolLister, createSkillLister, expandGroups } from './groups';
import { refuseUnattendedOAuth } from '~/mcp/oauth/unattended';

const user = { id: 'owner', role: 'USER' } as IUser;
const config = { type: 'streamable-http', url: 'https://a.example.com' } as ParsedServerConfig;
const whole = (server: string) => `${Constants.mcp_all}${Constants.mcp_delimiter}${server}`;

/** A listing of tools that no server says anything about. */
const plain = (keys: readonly string[]) => Object.fromEntries(keys.map((key) => [key, {}]));

describe('createServerToolLister', () => {
  const tool = (name: string) => ({ name, inputSchema: { type: 'object' as const } });
  type Snapshot = Awaited<
    ReturnType<
      Awaited<
        ReturnType<Parameters<typeof createServerToolLister>[0]['connect']>
      >['fetchToolsSnapshot']
    >
  >;
  const lister = (
    snapshot: Partial<Snapshot>,
    cached: Record<string, object> | null = null,
    signIn = false,
  ) =>
    createServerToolLister({
      getCachedTools: async () => cached,
      findPluginAuthsByKeys: async () => [],
      connect: async ({ oauthStart }) => {
        // As a connection asks before it makes a sign-in ready.
        const refusal = signIn ? refuseUnattendedOAuth(oauthStart) : undefined;
        if (refusal) throw refusal;
        return {
          fetchToolsSnapshot: async () =>
            ({ complete: true, tools: [tool('read'), tool('write')], ...snapshot }) as Snapshot,
        };
      },
    });

  it("answers from the owner's catalog, and asks the server where there is none", async () => {
    expect(await lister({}, { a_mcp_orders: {} })(user, 'orders', config)).toEqual({
      a_mcp_orders: {},
    });
    expect(Object.keys((await lister({}, {})(user, 'My orders', config)) ?? {})).toEqual([
      'read_mcp_My_orders',
      'write_mcp_My_orders',
    ]);
  });

  it('asks with the key of the agent, whatever state the values of the person are in', async () => {
    const connect = jest.fn(async () => ({
      fetchToolsSnapshot: async () => ({ complete: true, tools: [tool('read')] }) as Snapshot,
    }));
    const findPluginAuthsByKeys = jest.fn(() => Promise.reject(new Error('unreadable')));
    const list = createServerToolLister({
      connect,
      findPluginAuthsByKeys,
      getCachedTools: async () => null,
      readServerKey: async () => ({ KEY: 'made-up-agent-key' }),
    });
    const asking = { ...config, customUserVars: { KEY: { title: 'Key', description: '' } } };
    const keyed = { ...asking, agentKey: { agentId: 'agent_1', allowed: true } };
    const own = await list(user, 'orders', keyed as ParsedServerConfig);
    expect(Object.keys(own ?? {})).toEqual(['read_mcp_orders']);
    expect(findPluginAuthsByKeys).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ customUserVars: { KEY: 'made-up-agent-key' } }),
    );
    await expect(list(user, 'orders', asking as ParsedServerConfig)).rejects.toThrow();
  });

  it('answers nothing for a part of the tools, a refused sign-in or one still to be made', async () => {
    expect(await lister({ complete: false })(user, 'orders', config)).toBeNull();
    expect(
      await lister({ authenticationError: new Error('refused') })(user, 'orders', config),
    ).toBeNull();
    await expect(lister({}, null, true)(user, 'orders', config)).rejects.toMatchObject({
      code: 'mcp_reauth_required',
    });
    const asking = { ...config, customUserVars: { KEY: { title: 'Key', description: '' } } };
    expect(await lister({})(user, 'orders', asking as ParsedServerConfig)).toBeNull();
  });
});

describe('createSkillLister', () => {
  type Skill = Awaited<
    ReturnType<Parameters<typeof createSkillLister<string>>[0]['listSkillsByAccess']>
  >['skills'][number];
  /** Answers page by page, newest first, as the store does. */
  const lister = (skills: Skill[], shipped: string[] = [], plugged: string[] = []) =>
    createSkillLister<string>({
      getRoleByName: async () =>
        ({ permissions: { [PermissionTypes.SKILLS]: { [Permissions.USE]: true } } }) as never,
      findAccessibleResources: async () =>
        skills.map(({ _id }) => _id).filter((id) => ![...shipped, ...plugged].includes(id)),
      findPluginSkillIds: async () => plugged,
      withDeploymentSkillIds: (ids) => [...ids, ...shipped],
      listSkillsByAccess: async ({ accessibleIds, limit, cursor }) => {
        const from = Number(cursor ?? 0);
        const found = skills.filter(({ _id }) => accessibleIds.includes(_id));
        const next = from + limit;
        return {
          skills: found.slice(from, next),
          after: next < found.length ? String(next) : null,
        };
      },
    });
  const agent = (id: string, skills?: string[]) =>
    ({ id, skills, skills_enabled: true }) as unknown as AgentGraphNode;

  it('tells two skills of one name apart by their author', async () => {
    const { names } = await lister([
      { _id: 'a', name: 'refunds', authorName: 'Ada' },
      { _id: 'b', name: 'refunds', authorName: 'Bo' },
      { _id: 'c', name: 'prices', authorName: 'Bo' },
    ])(user, [agent('root')]);
    expect([...names.values()]).toEqual(['refunds (Ada)', 'refunds (Bo)', 'prices']);
  });

  it('lists the skills the deployment ships beside those the user was given', async () => {
    const skills = [
      { _id: 'a', name: 'refunds', authorName: 'Ada' },
      { _id: 'd', name: 'house style', authorName: 'Deployment' },
    ];
    const { byAgent } = await lister(skills, ['d'])(user, [agent('root')]);
    expect(byAgent.get('root')).toEqual(['a', 'd']);
  });

  it('leaves out a skill no run can use, and keeps one that is always on', async () => {
    const skill = (_id: string, rest: Partial<Skill> = {}) => ({
      _id,
      name: _id,
      authorName: 'Ada',
      ...rest,
    });
    const { byAgent } = await lister([
      skill('used'),
      skill('by hand', { disableModelInvocation: true }),
      skill('always on', { disableModelInvocation: true, alwaysApply: true }),
      skill('taken down', { alwaysApply: true, marketplace: { disabled: true } }),
    ])(user, [agent('root')]);
    expect(byAgent.get('root')).toEqual(['used', 'always on']);
  });

  it("finds an agent's own skill however many others its owner has", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({
      _id: `s${i}`,
      name: `skill ${i}`,
      authorName: 'Ada',
    }));
    const { byAgent, names, name } = await lister(many)(user, [
      agent('picks', ['s1499', 'deleted']),
      agent('all'),
    ]);
    expect(byAgent.get('picks')).toEqual(['s1499']);
    expect(names.get('s1499')).toBe('skill 1499');
    // More than a grant can list, which is not the same as none.
    expect(byAgent.get('all')).toBeNull();
    // The few a stored grant holds are still named, and none this user may not see.
    expect(names.has('s7')).toBe(false);
    expect((await name!(['s7', 'private'])).get('s7')).toBe('skill 7');
    expect((await name!(['private'])).has('private')).toBe(false);
  });
});

describe('expandGroups', () => {
  /** Every server is one the registry already knows. */
  const reached = {
    inspect: async () => ({}),
    loadServers: async () =>
      Object.fromEntries(
        ['a', 'b', 'c', 'd', 'orders', 'My orders', 'pay_mcp_orders'].map((name) => [name, config]),
      ),
  };

  const expand = (tools: string[], listed: Record<string, string[]>) =>
    expandGroups(
      {
        user,
        agents: new Map(),
        selections: [{ agentId: 'root', tools }],
        serverNames: ['orders', 'My orders', 'pay_mcp_orders'],
        ...reached,
      },
      {
        listTools: async (_user, name) => (listed[name] ? plain(listed[name]) : null),
        listSkills: async () => ({ byAgent: new Map(), names: new Map() }),
      },
    );

  it('finds a server by the spelling its agent selects it under', async () => {
    const { selections } = await expand([whole('My_orders')], {
      'My orders': ['read_mcp_My_orders'],
    });
    expect(selections).toEqual([{ agentId: 'root', tools: ['read_mcp_My_orders'] }]);
  });

  it('passes on what each server says of its tools, also of one selected by itself', async () => {
    const knownTools = jest.fn(async () => ({
      pay_mcp_bank: { effect: 'writes' as const },
      close_mcp_bank: {},
    }));
    const { groups } = await expandGroups(
      {
        user,
        agents: new Map(),
        selections: [
          { agentId: 'root', tools: [whole('orders'), 'pay_mcp_bank', 'close_mcp_bank'] },
        ],
        serverNames: ['orders', 'bank'],
        ...reached,
      },
      {
        listTools: async () => ({
          read_mcp_orders: { effect: 'reads' },
          drop_mcp_orders: {},
        }),
        knownTools,
        listSkills: async () => ({ byAgent: new Map(), names: new Map() }),
      },
    );
    expect(groups.effects).toEqual({ read_mcp_orders: 'reads', pay_mcp_bank: 'writes' });
    expect(knownTools.mock.calls).toEqual([[user.id, 'bank']]);
  });

  it('counts a server with more tools than a grant can list as unread', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `t${i}_mcp_orders`);
    const { selections, groups } = await expand([whole('orders'), 'web_search'], { orders: many });
    expect(selections).toEqual([{ agentId: 'root', tools: ['web_search'] }]);
    expect(groups.unread).toEqual([{ agentId: 'root', tools: [whole('orders')] }]);
  });

  it('gives each server the time the deployment sets, whatever the others take', async () => {
    const slow = ['a', 'b', 'c', 'd'];
    const { selections, groups } = await expandGroups(
      {
        user,
        agents: new Map(),
        selections: [{ agentId: 'root', tools: [...slow, 'orders'].map(whole) }],
        serverNames: [...slow, 'orders'],
        ...reached,
        timeoutMs: 50,
      },
      {
        listTools: (_user, name) =>
          name === 'orders'
            ? Promise.resolve(plain(['read_mcp_orders']))
            : new Promise(() => undefined),
        listSkills: async () => ({ byAgent: new Map(), names: new Map() }),
      },
    );
    expect(selections).toEqual([{ agentId: 'root', tools: ['read_mcp_orders'] }]);
    expect(groups.unread).toEqual([{ agentId: 'root', tools: slow.map(whole) }]);
  });

  it('lists the servers that are ready while another is still being inspected', async () => {
    const { selections, groups } = await expandGroups(
      {
        user,
        agents: new Map(),
        selections: [{ agentId: 'root', tools: ['a', 'orders'].map(whole) }],
        serverNames: ['a', 'orders'],
        ...reached,
        inspect: (name) => (name === 'a' ? new Promise(() => undefined) : Promise.resolve({})),
        timeoutMs: 50,
      },
      {
        listTools: async (_user, name) => plain([`read_mcp_${name}`]),
        listSkills: async () => ({ byAgent: new Map(), names: new Map() }),
      },
    );
    expect(selections).toEqual([{ agentId: 'root', tools: ['read_mcp_orders'] }]);
    expect(groups.unread).toEqual([{ agentId: 'root', tools: [whole('a')] }]);
  });

  it('gives each agent the tools that its own key lists, also where another key fails', async () => {
    const nodes = ['reader', 'writer', 'broken', 'person'].map((id) => ({
      id,
      secret_tools: id === 'person' ? [] : ['mcp_orders'],
    }));
    const lists: Record<string, string[]> = { reader: ['read'], writer: ['write'], person: ['me'] };
    const { selections, groups } = await expandGroups(
      {
        user,
        agents: new Map(nodes.map((node) => [node.id, node as unknown as AgentGraphNode])),
        selections: nodes.map(({ id }) => ({ agentId: id, tools: [whole('orders')] })),
        serverNames: ['orders'],
        ...reached,
      },
      {
        listTools: async (_user, name, { agentKey }) => {
          const list = lists[agentKey?.agentId ?? 'person'];
          return list ? plain(list.map((tool) => `${tool}_mcp_${name}`)) : null;
        },
        listSkills: async () => ({ byAgent: new Map(), names: new Map() }),
      },
    );
    expect(selections).toEqual([
      { agentId: 'reader', tools: ['read_mcp_orders'] },
      { agentId: 'writer', tools: ['write_mcp_orders'] },
      { agentId: 'person', tools: ['me_mcp_orders'] },
    ]);
    expect(groups.unread).toEqual([{ agentId: 'broken', tools: [whole('orders')] }]);
  });

  it('offers no tool that is named like the whole server', async () => {
    const { selections } = await expand([whole('orders')], {
      orders: [whole('orders'), 'read_mcp_orders'],
    });
    expect(selections).toEqual([{ agentId: 'root', tools: ['read_mcp_orders'] }]);
  });

  it('names a tool with its server apart where the key can be read in two ways', async () => {
    const { selections, groups } = await expand(
      ['ship_mcp_pay_mcp_orders', whole('orders'), whole('pay_mcp_orders')],
      {
        orders: ['charge_mcp_x_mcp_orders', 'read_mcp_orders'],
        pay_mcp_orders: ['read_mcp_pay_mcp_orders'],
      },
    );
    const item = mcpToolItem('pay_mcp_orders', 'read')!;
    expect(selections[0].tools).toEqual(
      [
        'read_mcp_orders',
        mcpToolItem('orders', 'charge_mcp_x')!,
        mcpToolItem('pay_mcp_orders', 'ship')!,
        item,
      ].sort(),
    );
    expect(groups.unclear).toEqual([]);
    expect(groups.includes(whole('pay_mcp_orders'), item)).toBe(true);
    expect(groups.includes(whole('orders'), item)).toBe(false);
  });

  it.each([
    [
      'two servers of the agent have it',
      ['orders', 'pay_mcp_orders'].map(whole),
      { orders: ['read_mcp_pay_mcp_orders'], pay_mcp_orders: ['read_mcp_pay_mcp_orders'] },
      'read_mcp_pay_mcp_orders',
    ],
    [
      'it means a tool of another server',
      [whole('orders')],
      { orders: ['read_mcp_pay_mcp_orders'] },
      'read_mcp_pay_mcp_orders',
    ],
    ['no server is known for it', ['read_mcp_gone_mcp_away'], {}, 'read_mcp_gone_mcp_away'],
    ['the agent has it by the text of a stored tool', ['mcp:orders:read'], {}, 'mcp:orders:read'],
    [
      'the agent has it by the text of a stored skill',
      [`skills:${'a'.repeat(24)}`],
      {},
      `skills:${'a'.repeat(24)}`,
    ],
    [
      'it is too long',
      [whole('pay_mcp_orders')],
      { pay_mcp_orders: [`${'x'.repeat(240)}_mcp_pay_mcp_orders`] },
      `${'x'.repeat(240)}_mcp_pay_mcp_orders`,
    ],
  ])('leaves a tool out and says so where %s', async (_why, tools, listed, key) => {
    const { selections, groups } = await expand(tools, listed as Record<string, string[]>);
    expect(selections).toEqual([]);
    expect(groups).toMatchObject({ unclear: [key], unread: [] });
  });

  it('offers only the tools whose key fits in a grant, picked with their server or one by one', async () => {
    const server = 's'.repeat(200);
    const [fits, long] = ['read', 't'.repeat(64)].map((tool) => `${tool}_mcp_${server}`);
    for (const tools of [[whole(server)], [fits, long]]) {
      const { selections, groups } = await expandGroups(
        {
          user,
          agents: new Map(),
          selections: [{ agentId: 'root', tools }],
          serverNames: [server],
          inspect: async () => ({}),
          loadServers: async () => ({ [server]: config }),
        },
        {
          listTools: async () => plain([fits, long]),
          listSkills: async () => ({ byAgent: new Map(), names: new Map() }),
        },
      );
      expect(selections).toEqual([{ agentId: 'root', tools: [fits] }]);
      expect(groups).toMatchObject({ unclear: [long], unread: [] });
      const choice = {
        offerDigest: '0'.repeat(64),
        expectedRevision: null,
        lifetimeHours: 168,
        allow: {},
        tools: selections[0].tools,
      };
      expect(confirmRunGrantSchema.safeParse(choice).success).toBe(true);
    }
  });
});
