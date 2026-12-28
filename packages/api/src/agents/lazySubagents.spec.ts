import { ErrorTypes } from 'librechat-data-provider';
import { MemoryAccess, SkillsScope } from 'librechat-data-provider';
import type { CodeWorkspaceSelectionErrorReason } from 'librechat-data-provider';
import type { CodeExecutionContext } from './execution';
import type { GraphMemberPin } from './lazySubagents';
import {
  getTeamConfigId,
  guardUnavailableSubagent,
  getLazySubagentConfigId,
  createGraphMemberInitializer,
  createViewableSubagentLoader,
  createRoutedGraphMemberLoader,
  resolveSubagentCodeAvailability,
} from './lazySubagents';
import { CodeWorkspaceSelectionError } from '~/code/errors';
import { isFatalAgentInitializationError } from './errors';

const agent = {
  id: 'child-agent',
  name: 'Child',
  description: 'Delegated work',
  provider: 'openAI',
  model: 'gpt-5',
  model_parameters: {
    temperature: 0,
    maxContextTokens: 128000,
    max_context_tokens: null,
    max_output_tokens: null,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
  },
  version: 4,
};

describe('getTeamConfigId', () => {
  const team = {
    type: 'team',
    name: 'Team',
    description: 'Looks things up',
    agent_ids: ['one', 'two'],
    edges: [{ from: 'one', to: 'two', edgeType: 'direct' as const }],
    entry_agent_id: 'one',
    result_agent_id: 'two',
  };
  const loaded = (id: string, change = {}) => ({ id, source: { ...agent, id, ...change } });
  const members = [loaded('one'), loaded('two')];

  it('is the same however the setup of a run changed its members', () => {
    const changed = members.map((member) => ({ ...member, instructions: 'It is 9 AM.' }));
    expect(getTeamConfigId({ ...team }, changed)).toBe(getTeamConfigId(team, members));
  });

  it('changes with the team and with each of its members', () => {
    const [one, two] = ['one', 'two'].map((id) => loaded(id, { instructions: 'In French.' }));
    const ids = [
      getTeamConfigId(team, members),
      getTeamConfigId(team, [one, members[1]]),
      getTeamConfigId(team, [members[0], two]),
      getTeamConfigId({ ...team, edges: [] }, members),
      getTeamConfigId({ ...team, result_agent_id: 'one' }, members),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('getLazySubagentConfigId', () => {
  it('changes when initializer-relevant config changes', () => {
    const original = getLazySubagentConfigId(agent);
    const changed = getLazySubagentConfigId({
      ...agent,
      instructions: 'Use concise answers.',
    });

    expect(changed).not.toBe(original);
  });

  it('changes with what the agent runs on, and stays what it was for one that runs here', () => {
    const own = getLazySubagentConfigId(agent);
    const bind = (id: string) =>
      getLazySubagentConfigId({ ...agent, sdk_runtime: { id, protocolVersion: 1 } });
    expect(new Set([own, bind('one'), bind('two')]).size).toBe(3);
    expect(getLazySubagentConfigId({ ...agent, sdk_runtime: null })).toBe(own);
  });

  it('changes when model-advertised identity changes', () => {
    expect(getLazySubagentConfigId({ ...agent, name: 'Renamed child' })).not.toBe(
      getLazySubagentConfigId(agent),
    );
  });

  it('changes when the Git author identity changes', () => {
    expect(
      getLazySubagentConfigId({
        ...agent,
        git_identity: { name: 'First Agent', email: 'first@example.com' },
      }),
    ).not.toBe(
      getLazySubagentConfigId({
        ...agent,
        git_identity: { name: 'Second Agent', email: 'second@example.com' },
      }),
    );
  });

  it('is stable across key order and excludes secret values', () => {
    const first = getLazySubagentConfigId({
      ...agent,
      tool_kwargs: { retry: 2, access_token: 'first-secret' },
    });
    const second = getLazySubagentConfigId({
      ...agent,
      tool_kwargs: { access_token: 'second-secret', retry: 2 },
    });

    expect(second).toBe(first);
  });

  it('includes token-budget settings in the descriptor identity', () => {
    expect(getLazySubagentConfigId({ ...agent, tool_kwargs: { max_tokens: 1024 } })).not.toBe(
      getLazySubagentConfigId({ ...agent, tool_kwargs: { max_tokens: 2048 } }),
    );
  });

  it('includes the persisted version in the descriptor identity', () => {
    expect(getLazySubagentConfigId({ ...agent, version: 5 })).not.toBe(
      getLazySubagentConfigId(agent),
    );
  });

  it('changes when the linked instructions prompt changes, even at the same version', () => {
    const linkedA = {
      ...agent,
      instructionsPrompt: {
        source: 'native' as const,
        groupId: 'group-a',
        selection: { type: 'production' as const },
      },
    };
    const linkedB = {
      ...agent,
      instructionsPrompt: {
        source: 'native' as const,
        groupId: 'group-b',
        selection: { type: 'production' as const },
      },
    };

    // Same `version` on both sides reproduces a revert that restores an older link
    // without bumping the version number.
    expect(getLazySubagentConfigId(linkedA)).not.toBe(getLazySubagentConfigId(linkedB));
  });

  it('changes when a linked Langfuse prompt pins a different version, even at the same groupId', () => {
    const pinnedV3 = {
      ...agent,
      instructionsPrompt: {
        source: 'langfuse' as const,
        groupId: 'group-a',
        selection: { type: 'exact' as const, version: 3 },
      },
    };
    const pinnedV4 = {
      ...agent,
      instructionsPrompt: {
        source: 'langfuse' as const,
        groupId: 'group-a',
        selection: { type: 'exact' as const, version: 4 },
      },
    };

    expect(getLazySubagentConfigId(pinnedV3)).not.toBe(getLazySubagentConfigId(pinnedV4));
  });

  it('leaves the descriptor identity unchanged for an agent with no linked prompt', () => {
    const withoutLink = getLazySubagentConfigId(agent);
    const explicitlyUnset = getLazySubagentConfigId({ ...agent, instructionsPrompt: undefined });

    expect(explicitlyUnset).toBe(withoutLink);
  });

  it('changes when the text-only switch changes', () => {
    expect(getLazySubagentConfigId({ ...agent, text_only: true })).not.toBe(
      getLazySubagentConfigId(agent),
    );
  });

  it('changes when the owner changes what callers may add', () => {
    expect(getLazySubagentConfigId({ ...agent, allow_caller_instructions: false })).not.toBe(
      getLazySubagentConfigId(agent),
    );
  });

  it('changes when the owner chooses what it does with memories, and only then', () => {
    const id = getLazySubagentConfigId(agent);
    expect(getLazySubagentConfigId({ ...agent, memory_access: MemoryAccess.none })).not.toBe(id);
    expect(getLazySubagentConfigId({ ...agent, memory_access: null })).toBe(id);
  });

  it('changes when the persisted skill catalog scope changes', () => {
    expect(
      getLazySubagentConfigId({
        ...agent,
        skills_enabled: true,
        skills_scope: SkillsScope.none,
      }),
    ).not.toBe(
      getLazySubagentConfigId({
        ...agent,
        skills_enabled: true,
        skills_scope: SkillsScope.all,
      }),
    );
  });
});

describe('createViewableSubagentLoader', () => {
  it('reads and checks VIEW once per subagent, and hides what the principal cannot view', async () => {
    const getAgent = jest.fn(async (id: string) => (id === 'missing' ? null : { id }));
    const canView = jest.fn(async (candidate: { id: string }) => candidate.id !== 'hidden');
    const load = createViewableSubagentLoader({ getAgent, canView });

    await expect(Promise.all([load('child'), load('child')])).resolves.toEqual([
      { id: 'child' },
      { id: 'child' },
    ]);
    await expect(load('hidden')).resolves.toBeNull();
    await expect(load('missing')).resolves.toBeNull();
    expect(getAgent).toHaveBeenCalledTimes(3);
    expect(canView).toHaveBeenCalledTimes(2);
  });

  it('shares a failed read with every caller', async () => {
    const getAgent = jest.fn(async () => {
      throw new Error('transient read');
    });
    const load = createViewableSubagentLoader({ getAgent, canView: async () => true });
    await expect(load('child')).rejects.toThrow('transient read');
    await expect(load('child')).rejects.toThrow('transient read');
    expect(getAgent).toHaveBeenCalledTimes(1);
  });
});

describe('subagent code availability', () => {
  const context = { environmentId: 'vm', environmentType: 'attached' } as CodeExecutionContext;

  it('keeps the resolved route when the workspace is usable', async () => {
    await expect(
      resolveSubagentCodeAvailability({
        agentId: 'child',
        codeEnvAvailable: true,
        statefulCodeSessions: true,
        resolveContext: async () => context,
      }),
    ).resolves.toEqual({
      codeEnvAvailable: true,
      statefulCodeSessions: true,
      codeExecutionContext: context,
    });
  });

  it('reports a missing workspace instead of throwing, and turns code off', async () => {
    await expect(
      resolveSubagentCodeAvailability({
        agentId: 'child',
        codeEnvAvailable: true,
        statefulCodeSessions: true,
        resolveContext: async () => {
          throw new CodeWorkspaceSelectionError('required');
        },
      }),
    ).resolves.toEqual({
      codeEnvAvailable: false,
      statefulCodeSessions: false,
      codeWorkspaceUnavailable: 'required',
    });
  });

  it.each([new CodeWorkspaceSelectionError('locked'), new Error('not configured')])(
    'propagates %s',
    async (error) => {
      await expect(
        resolveSubagentCodeAvailability({
          agentId: 'child',
          codeEnvAvailable: true,
          statefulCodeSessions: true,
          resolveContext: async () => {
            throw error;
          },
        }),
      ).rejects.toBe(error);
    },
  );

  it('lists an unavailable subagent with the reason and never resolves it', async () => {
    const resolve = jest.fn(async () => 'config');
    const guarded = guardUnavailableSubagent({
      description: 'Reviews PRs.',
      codeWorkspaceUnavailable: 'missing',
      resolve,
    });
    expect(guarded.description).toContain('Unavailable in this conversation');
    await expect(guarded.resolve({})).rejects.toMatchObject({
      code: ErrorTypes.CODE_WORKSPACE_UNAVAILABLE,
      reason: 'missing',
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(guardUnavailableSubagent({ description: 'Reviews PRs.', resolve })).toEqual({
      description: 'Reviews PRs.',
      resolve,
    });
  });
});

describe('createRoutedGraphMemberLoader', () => {
  const signal = new AbortController().signal;
  type Deps = Parameters<typeof createRoutedGraphMemberLoader<{ id: string }, string>>[0];
  const setup = (overrides: Partial<Deps> = {}) => {
    const skipped = new Set<string>();
    const deps: Deps = {
      getShared: jest.fn((_memberId: string): string | undefined => undefined),
      isSkipped: jest.fn((memberId: string) => skipped.has(memberId)),
      skip: jest.fn((memberId: string) => {
        skipped.add(memberId);
      }),
      getAgent: jest.fn(async (memberId: string) => ({ id: memberId })),
      canView: jest.fn(async () => true),
      initialize: jest.fn(
        async ({ memberId, context }: { memberId: string; context: { executionId: string } }) =>
          `${memberId}@${context.executionId}`,
      ),
      isFatal: jest.fn(() => false),
      ...overrides,
    };
    return { deps, load: createRoutedGraphMemberLoader<{ id: string }, string>(deps) };
  };

  it('initializes a member as a child of the routed parent execution', async () => {
    const { deps, load } = setup();

    await expect(load('member', 'run-parent', signal)).resolves.toBe(
      'member@run-parent:graph:member',
    );
    expect(deps.initialize).toHaveBeenCalledWith({
      agent: { id: 'member' },
      memberId: 'member',
      context: { signal, parentRunId: 'run-parent', executionId: 'run-parent:graph:member' },
    });
  });

  it('reuses a shared member and never initializes a skipped or unviewable one', async () => {
    const shared = setup({ getShared: jest.fn(() => 'shared-config') });
    await expect(shared.load('member', 'run-parent', signal)).resolves.toBe('shared-config');
    expect(shared.deps.getAgent).not.toHaveBeenCalled();

    const hidden = setup({ canView: jest.fn(async () => false) });
    await expect(hidden.load('member', 'run-parent', signal)).resolves.toBeNull();
    await expect(hidden.load('member', 'run-other', signal)).resolves.toBeNull();
    expect(hidden.deps.getAgent).toHaveBeenCalledTimes(1);
    expect(hidden.deps.initialize).not.toHaveBeenCalled();
  });

  it('drops a member that fails to initialize unless the failure is fatal', async () => {
    const failure = new Error('tools failed to load');
    const recoverable = setup({ initialize: jest.fn().mockRejectedValue(failure) });
    await expect(recoverable.load('member', 'run-parent', signal)).resolves.toBeNull();

    const fatal = setup({
      initialize: jest.fn().mockRejectedValue(failure),
      isFatal: jest.fn(() => true),
    });
    await expect(fatal.load('member', 'run-parent', signal)).rejects.toBe(failure);

    const aborted = new AbortController();
    aborted.abort(new Error('canceled'));
    await expect(fatal.load('member', 'run-parent', aborted.signal)).rejects.toThrow('canceled');
  });
});

describe('createGraphMemberInitializer', () => {
  type Member = typeof agent;
  interface Flags {
    statefulCodeSessions: boolean;
  }
  interface Context {
    signal: AbortSignal;
  }
  interface Inputs {
    agent: Member;
    agentId: string;
    context: Context;
    configId: string;
    codeFlags?: Flags;
    codeWorkspaceUnavailable?: CodeWorkspaceSelectionErrorReason;
  }
  const context: Context = { signal: new AbortController().signal };
  const built: Member = { ...agent, id: 'member' };
  const edited: Member = { ...built, model: 'gpt-5-mini', version: 5 };
  const pinnedFlags: Flags = { statefulCodeSessions: true };
  const freshFlags: Flags = { statefulCodeSessions: false };
  const hostArgs = { machine: { description: 'Machine to run on.' } };
  const pinOf = (overrides: Partial<GraphMemberPin<Flags>> = {}): GraphMemberPin<Flags> => ({
    configId: getLazySubagentConfigId(built),
    subagentCodeFlags: pinnedFlags,
    ...overrides,
  });

  /**
   * Stands in for `initializeLoadedSubagent`: the config id check, then the refusal
   * `SubagentCodeRouting.place` makes for an unavailable default route nothing else replaces.
   */
  const setup = ({ pin, follows = false }: { pin?: GraphMemberPin<Flags>; follows?: boolean }) => {
    const initialize = jest.fn(async (input: Inputs) => {
      if (getLazySubagentConfigId(input.agent) !== input.configId) {
        throw new Error(`Subagent ${input.agentId} changed before it could be initialized.`);
      }
      if (input.codeWorkspaceUnavailable != null && !follows) {
        throw new CodeWorkspaceSelectionError(input.codeWorkspaceUnavailable);
      }
      return `${input.agentId}:${input.agent.model}`;
    });
    const getFlags = jest.fn(() => freshFlags);
    const getPin = jest.fn((_memberId: string) => pin);
    return {
      initialize,
      getFlags,
      getPin,
      member: createGraphMemberInitializer<Member, Flags, Context, string>({
        getPin,
        getFlags,
        initialize,
      }),
    };
  };

  it('initializes an unchanged member with the inputs its run was built with', async () => {
    const { member, initialize, getFlags, getPin } = setup({ pin: pinOf() });

    await expect(member({ agent: built, memberId: 'member', context, pinned: true })).resolves.toBe(
      'member:gpt-5',
    );
    expect(getPin).toHaveBeenCalledWith('member');
    expect(getFlags).not.toHaveBeenCalled();
    expect(initialize).toHaveBeenCalledWith({
      agent: built,
      agentId: 'member',
      context,
      configId: getLazySubagentConfigId(built),
      codeFlags: pinnedFlags,
    });
  });

  it('refuses a member whose document changed after the run was built', async () => {
    const { member } = setup({ pin: pinOf() });

    const refusal = await member({
      agent: edited,
      memberId: 'member',
      context,
      pinned: true,
    }).catch((error: Error) => error);
    expect(refusal).toEqual(new Error('Subagent member changed before it could be initialized.'));
    expect(isFatalAgentInitializationError(refusal)).toBe(false);
    /** Read fresh, the same edit passes a check against its own id and initializes. */
    await expect(
      member({ agent: edited, memberId: 'member', context, pinned: false }),
    ).resolves.toBe('member:gpt-5-mini');
  });

  it('keeps a member unavailable when its machine recovers after the build', async () => {
    const guarded = setup({ pin: pinOf({ codeWorkspaceUnavailable: 'worker_unavailable' }) });
    const refusal = await guarded
      .member({ agent: built, memberId: 'member', context, pinned: true })
      .catch((error: Error) => error);
    expect(refusal).toEqual(
      new Error(
        'Graph member member has no usable code workspace in this run (worker_unavailable).',
      ),
    );
    expect(isFatalAgentInitializationError(refusal)).toBe(false);
    expect(guarded.initialize).not.toHaveBeenCalled();

    /** With per-call choices routing decides, and its refusal is the same member failure. */
    const routable = setup({
      pin: pinOf({ codeWorkspaceUnavailable: 'missing', subagentHostArgs: hostArgs }),
    });
    const routed = await routable
      .member({ agent: built, memberId: 'member', context, pinned: true })
      .catch((error: Error) => error);
    expect(routed).toEqual(
      new Error('Graph member member has no usable code workspace in this run (missing).'),
    );
    expect(isFatalAgentInitializationError(routed)).toBe(false);
    expect(isFatalAgentInitializationError(new CodeWorkspaceSelectionError('missing'))).toBe(true);
    expect(routable.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ codeWorkspaceUnavailable: 'missing', codeFlags: pinnedFlags }),
    );
  });

  it('lets an unavailable member follow a machine it listed', async () => {
    const { member, initialize, getFlags } = setup({
      pin: pinOf({ codeWorkspaceUnavailable: 'required', subagentHostArgs: hostArgs }),
      follows: true,
    });

    await expect(member({ agent: built, memberId: 'member', context, pinned: true })).resolves.toBe(
      'member:gpt-5',
    );
    expect(getFlags).not.toHaveBeenCalled();
    expect(initialize).toHaveBeenCalledWith({
      agent: built,
      agentId: 'member',
      context,
      configId: getLazySubagentConfigId(built),
      codeFlags: pinnedFlags,
      codeWorkspaceUnavailable: 'required',
    });
  });

  it.each([
    ['a locked decision', new CodeWorkspaceSelectionError('locked')],
    ['an unrelated failure', new Error('tools failed to load')],
  ])('propagates %s from an unavailable member unchanged', async (_case, error) => {
    const { member, initialize } = setup({
      pin: pinOf({ codeWorkspaceUnavailable: 'required', subagentHostArgs: hostArgs }),
    });
    initialize.mockRejectedValueOnce(error);

    await expect(member({ agent: built, memberId: 'member', context, pinned: true })).rejects.toBe(
      error,
    );
  });

  it('keeps a workspace failure fatal for a member the build recorded as available', async () => {
    const error = new CodeWorkspaceSelectionError('worker_unavailable');
    const { member, initialize } = setup({ pin: pinOf() });
    initialize.mockRejectedValueOnce(error);

    await expect(member({ agent: built, memberId: 'member', context, pinned: true })).rejects.toBe(
      error,
    );
  });

  it.each([
    ['has no record', undefined, true],
    ['initializes while the run is built', pinOf({ codeWorkspaceUnavailable: 'missing' }), false],
  ])('reads a member that %s fresh', async (_case, pin, pinned) => {
    const { member, initialize, getFlags } = setup({ pin });

    await expect(member({ agent: edited, memberId: 'member', context, pinned })).resolves.toBe(
      'member:gpt-5-mini',
    );
    expect(getFlags).toHaveBeenCalledWith(edited);
    expect(initialize).toHaveBeenCalledWith({
      agent: edited,
      agentId: 'member',
      context,
      configId: getLazySubagentConfigId(edited),
      codeFlags: freshFlags,
    });
  });

  it('drops a changed or unavailable member from a routed parent instead of failing its call', async () => {
    const signal = new AbortController().signal;
    const load = (pin: GraphMemberPin<Flags> | undefined, stored: Member, pinned: boolean) => {
      const { member } = setup({ pin });
      return createRoutedGraphMemberLoader<Member, string>({
        getShared: () => undefined,
        isSkipped: () => false,
        skip: () => undefined,
        getAgent: async () => stored,
        canView: async () => true,
        initialize: ({ agent: loaded, memberId }) =>
          member({ agent: loaded, memberId, context, pinned }),
        isFatal: (error) => isFatalAgentInitializationError(error),
      })('member', 'run-parent', signal);
    };

    await expect(load(pinOf(), built, true)).resolves.toBe('member:gpt-5');
    await expect(load(pinOf(), edited, true)).resolves.toBeNull();
    const unavailable = pinOf({ codeWorkspaceUnavailable: 'missing', subagentHostArgs: hostArgs });
    await expect(load(unavailable, built, true)).resolves.toBeNull();
    /** The raw routing refusal is fatal, so without the pin's translation the call would fail. */
    await expect(
      createRoutedGraphMemberLoader<Member, string>({
        getShared: () => undefined,
        isSkipped: () => false,
        skip: () => undefined,
        getAgent: async () => built,
        canView: async () => true,
        initialize: async () => {
          throw new CodeWorkspaceSelectionError('missing');
        },
        isFatal: (error) => isFatalAgentInitializationError(error),
      })('member', 'run-parent', signal),
    ).rejects.toMatchObject({ code: ErrorTypes.CODE_WORKSPACE_UNAVAILABLE });
  });
});
