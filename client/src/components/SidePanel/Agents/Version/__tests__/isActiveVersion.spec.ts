import type { AgentState, VersionRecord } from '../types';
import { isActiveVersion, findActiveVersion } from '../isActiveVersion';

describe('isActiveVersion', () => {
  const createVersion = (overrides = {}): VersionRecord => ({
    name: 'Test Agent',
    description: 'Test Description',
    instructions: 'Test Instructions',
    artifacts: 'default',
    tools: ['tool1', 'tool2'],
    capabilities: ['capability1', 'capability2'],
    ...overrides,
  });

  const createAgentState = (overrides = {}): AgentState => ({
    name: 'Test Agent',
    description: 'Test Description',
    instructions: 'Test Instructions',
    artifacts: 'default',
    tools: ['tool1', 'tool2'],
    capabilities: ['capability1', 'capability2'],
    ...overrides,
  });

  test('matches empty editor defaults with a legacy version until a value is set', () => {
    const version = createVersion({
      description: undefined,
      instructions: undefined,
      tool_resources: {},
    });
    const current = createAgentState({
      description: '',
      instructions: '',
      skills_scope: 'none',
      skills_enabled: false,
      skill_authoring_enabled: false,
      memory_scope: 'user',
      support_contact: { name: '', email: '' },
      model_parameters: { temperature: undefined },
      tool_resources: { context: { file_ids: [] } },
    });
    expect(findActiveVersion([version], current)).toBe(version);
    expect(
      findActiveVersion(
        [version],
        createAgentState({ ...current, support_contact: { name: 'Sam' } }),
      ),
    ).toBeNull();
  });

  test('matches legacy picks by the catalog available at runtime', () => {
    const skills = ['garden'];
    const selected = createVersion({ skills, skills_enabled: true, skills_scope: 'selected' });
    const off = createVersion({ skills, skills_scope: 'none' });
    for (const skills_enabled of [true, false, undefined]) {
      const current = createAgentState({ skills, skills_enabled });
      expect(findActiveVersion([selected, off], current)).toBe(skills_enabled ? selected : off);
    }
  });

  test.each(['tools', 'capabilities', 'skills'])(
    'prefers the saved shape of %s but recognizes an inherited empty list',
    (key) => {
      const absent = createVersion({ [key]: undefined });
      const empty = createVersion({ [key]: [] });
      const current = createAgentState({ [key]: [], edges: [] });
      expect(findActiveVersion([absent, empty], current)).toBe(empty);
      expect(findActiveVersion([absent], current)).toBe(absent);
      expect(findActiveVersion([empty, absent], createAgentState({ [key]: undefined }))).toBe(
        absent,
      );
    },
  );

  test('returns true for the first version in versions array when currentAgent is null', () => {
    const versions = [
      createVersion({ name: 'First Version' }),
      createVersion({ name: 'Second Version' }),
    ];

    expect(isActiveVersion(versions[0], null, versions)).toBe(true);
    expect(isActiveVersion(versions[1], null, versions)).toBe(false);
  });

  test('returns true when all fields match exactly', () => {
    const version = createVersion();
    const currentAgent = createAgentState();
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
  });

  test('returns false when names do not match', () => {
    const version = createVersion();
    const currentAgent = createAgentState({ name: 'Different Name' });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns false when descriptions do not match', () => {
    const version = createVersion();
    const currentAgent = createAgentState({ description: 'Different Description' });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns false when instructions do not match', () => {
    const version = createVersion();
    const currentAgent = createAgentState({ instructions: 'Different Instructions' });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns false when artifacts do not match', () => {
    const version = createVersion();
    const currentAgent = createAgentState({ artifacts: 'different_artifacts' });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns false when handoff edges do not match', () => {
    const version = createVersion({
      edges: [{ from: 'router', to: 'researcher', edgeType: 'handoff' }],
    });
    const currentAgent = createAgentState({
      edges: [{ from: 'router', to: 'writer', edgeType: 'handoff' }],
    });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns true when handoff edges match', () => {
    const edges = [
      {
        from: 'router',
        to: 'researcher',
        edgeType: 'handoff',
        description: 'Delegate research',
        prompt: 'Provide the research brief',
        promptKey: 'context',
      },
    ];
    const version = createVersion({ edges });
    const currentAgent = createAgentState({ edges: edges.map((edge) => ({ ...edge })) });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
  });

  test('matches tools regardless of order', () => {
    const version = createVersion({ tools: ['tool1', 'tool2'] });
    const currentAgent = createAgentState({ tools: ['tool2', 'tool1'] });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
  });

  test('returns false when tools arrays have different lengths', () => {
    const version = createVersion({ tools: ['tool1', 'tool2'] });
    const currentAgent = createAgentState({ tools: ['tool1', 'tool2', 'tool3'] });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns false when tools do not match', () => {
    const version = createVersion({ tools: ['tool1', 'tool2'] });
    const currentAgent = createAgentState({ tools: ['tool1', 'different'] });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('matches capabilities regardless of order', () => {
    const version = createVersion({ capabilities: ['capability1', 'capability2'] });
    const currentAgent = createAgentState({ capabilities: ['capability2', 'capability1'] });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
  });

  test('returns false when capabilities arrays have different lengths', () => {
    const version = createVersion({ capabilities: ['capability1', 'capability2'] });
    const currentAgent = createAgentState({
      capabilities: ['capability1', 'capability2', 'capability3'],
    });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  test('returns false when capabilities do not match', () => {
    const version = createVersion({ capabilities: ['capability1', 'capability2'] });
    const currentAgent = createAgentState({ capabilities: ['capability1', 'different'] });
    const versions = [version];

    expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
  });

  describe('edge cases', () => {
    test('handles missing tools arrays', () => {
      const version = createVersion({ tools: undefined });
      const currentAgent = createAgentState({ tools: undefined });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('handles when version has tools but agent does not', () => {
      const version = createVersion({ tools: ['tool1', 'tool2'] });
      const currentAgent = createAgentState({ tools: undefined });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles when agent has tools but version does not', () => {
      const version = createVersion({ tools: undefined });
      const currentAgent = createAgentState({ tools: ['tool1', 'tool2'] });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles missing capabilities arrays', () => {
      const version = createVersion({ capabilities: undefined });
      const currentAgent = createAgentState({ capabilities: undefined });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('handles when version has capabilities but agent does not', () => {
      const version = createVersion({ capabilities: ['capability1', 'capability2'] });
      const currentAgent = createAgentState({ capabilities: undefined });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles when agent has capabilities but version does not', () => {
      const version = createVersion({ capabilities: undefined });
      const currentAgent = createAgentState({ capabilities: ['capability1', 'capability2'] });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles null values in fields', () => {
      const version = createVersion({ name: null });
      const currentAgent = createAgentState({ name: null });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('handles empty versions array', () => {
      const version = createVersion();
      const currentAgent = createAgentState();
      const versions = [];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles empty arrays for tools', () => {
      const version = createVersion({ tools: [] });
      const currentAgent = createAgentState({ tools: [] });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('handles empty arrays for capabilities', () => {
      const version = createVersion({ capabilities: [] });
      const currentAgent = createAgentState({ capabilities: [] });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('treats missing and empty handoff edges as equivalent', () => {
      const version = createVersion({ edges: undefined });
      const currentAgent = createAgentState({ edges: [] });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('handles missing artifacts field', () => {
      const version = createVersion({ artifacts: undefined });
      const currentAgent = createAgentState({ artifacts: undefined });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('handles when version has artifacts but agent does not', () => {
      const version = createVersion();
      const currentAgent = createAgentState({ artifacts: undefined });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles when agent has artifacts but version does not', () => {
      const version = createVersion({ artifacts: undefined });
      const currentAgent = createAgentState();
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('handles empty string for artifacts', () => {
      const version = createVersion({ artifacts: '' });
      const currentAgent = createAgentState({ artifacts: '' });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });
  });

  describe('restricted instructions-prompt links', () => {
    const restrictedStub = { source: 'native', restricted: true };
    const visibleLink = {
      source: 'native',
      groupId: 'group-a',
      selection: { type: 'production' },
    };

    test('a restricted stub with matchesCurrent true matches an equally restricted current link', () => {
      const version = createVersion({
        instructionsPrompt: { ...restrictedStub, matchesCurrent: true },
      });
      const currentAgent = createAgentState({
        instructionsPrompt: { ...restrictedStub },
      });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('a restricted stub with matchesCurrent false does not match, even on the latest/only version', () => {
      const version = createVersion({
        instructionsPrompt: { ...restrictedStub, matchesCurrent: false },
      });
      const currentAgent = createAgentState({
        instructionsPrompt: { ...restrictedStub },
      });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('a restricted stub with no matchesCurrent flag does not match', () => {
      const version = createVersion({
        instructionsPrompt: { ...restrictedStub },
      });
      const currentAgent = createAgentState({
        instructionsPrompt: { ...restrictedStub },
      });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('an older version with matchesCurrent true matches, even though a later snapshot does not', () => {
      // A revert `$set`s the document without appending a version, so the current
      // link can equal an older entry while the latest-appended one does not.
      const olderVersion = createVersion({
        name: 'Older Version',
        instructionsPrompt: { ...restrictedStub, matchesCurrent: true },
      });
      const latestVersion = createVersion({
        name: 'Latest Version',
        instructionsPrompt: { ...restrictedStub, matchesCurrent: false },
      });
      const currentAgent = createAgentState({
        name: 'Older Version',
        instructionsPrompt: { ...restrictedStub },
      });
      const versions = [olderVersion, latestVersion];

      expect(isActiveVersion(olderVersion, currentAgent, versions)).toBe(true);
      expect(isActiveVersion(latestVersion, currentAgent, versions)).toBe(false);
    });

    test('a restricted stub on only the version side is not active, even with matchesCurrent true', () => {
      const version = createVersion({
        instructionsPrompt: { ...restrictedStub, matchesCurrent: true },
      });
      const currentAgent = createAgentState({ instructionsPrompt: { ...visibleLink } });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('a restricted stub on only the current-agent side is not active', () => {
      const version = createVersion({ instructionsPrompt: { ...visibleLink } });
      const currentAgent = createAgentState({ instructionsPrompt: { ...restrictedStub } });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('visible, equal links still match', () => {
      const version = createVersion({ instructionsPrompt: { ...visibleLink } });
      const currentAgent = createAgentState({ instructionsPrompt: { ...visibleLink } });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('visible links with different groups do not match', () => {
      const version = createVersion({ instructionsPrompt: { ...visibleLink } });
      const currentAgent = createAgentState({
        instructionsPrompt: { ...visibleLink, groupId: 'group-b' },
      });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('a Langfuse link with a pinned version matches an identical Langfuse link', () => {
      const langfuseLink = {
        source: 'langfuse',
        groupId: 'group-a',
        selection: { type: 'exact', version: 3 },
      };
      const version = createVersion({ instructionsPrompt: { ...langfuseLink } });
      const currentAgent = createAgentState({ instructionsPrompt: { ...langfuseLink } });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('a Langfuse link does not match a native link with the same groupId and selection shape', () => {
      const version = createVersion({
        instructionsPrompt: {
          source: 'langfuse',
          groupId: 'group-a',
          selection: { type: 'production' },
        },
      });
      const currentAgent = createAgentState({
        instructionsPrompt: { ...visibleLink },
      });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(false);
    });

    test('a restricted stub carrying source "langfuse" matches an equally restricted current link', () => {
      const restrictedLangfuseStub = { source: 'langfuse', restricted: true };
      const version = createVersion({
        instructionsPrompt: { ...restrictedLangfuseStub, matchesCurrent: true },
      });
      const currentAgent = createAgentState({
        instructionsPrompt: { ...restrictedLangfuseStub },
      });
      const versions = [version];

      expect(isActiveVersion(version, currentAgent, versions)).toBe(true);
    });

    test('with currentAgent null, restricted stubs never match each other, even index 0 against itself', () => {
      // There is no currentAgent here to resolve `matchesCurrent` against, so comparing
      // one version's restricted stub to another's must not trust either side's flag —
      // that flag only describes a comparison against the current agent. Base semantics
      // (never match a restricted stub against anything, including itself) apply, so
      // neither entry is reported active, matching how index 0 behaved before the
      // `matchesCurrent`-trusting server flag existed.
      const versions = [
        createVersion({
          name: 'Same Name',
          instructionsPrompt: { ...restrictedStub, matchesCurrent: true },
        }),
        createVersion({
          name: 'Same Name',
          instructionsPrompt: { ...restrictedStub, matchesCurrent: false },
        }),
      ];

      expect(isActiveVersion(versions[0], null, versions)).toBe(false);
      expect(isActiveVersion(versions[1], null, versions)).toBe(false);
    });
  });

  test('marks the version holding the agent files, not a newer one with other files', () => {
    const files = (...file_ids: string[]) => ({ file_search: { file_ids } });
    const saved = createVersion({ tool_resources: files('one', 'two') });
    const restored = createVersion({ tool_resources: files('one') });
    const versions = [saved, restored];

    expect(findActiveVersion(versions, createAgentState({ tool_resources: files('one') }))).toBe(
      restored,
    );
  });

  test('reads the files of a version that stored file objects instead of ids', () => {
    const current = createAgentState({ tool_resources: { file_search: { file_ids: ['one'] } } });
    const hydrated = createVersion({
      tool_resources: { file_search: { files: [{ file_id: 'one' }] } },
    });

    expect(findActiveVersion([hydrated], current)).toBe(hydrated);
  });

  test('marks no version that would add or drop a file', () => {
    const files = (...file_ids: string[]) => ({ file_search: { file_ids } });
    const current = createAgentState({ tool_resources: files('one', 'two') });
    const saved = createVersion({ tool_resources: files('one') });

    expect(findActiveVersion([saved], current)).toBeNull();
    const larger = createVersion({ tool_resources: files('one', 'two', 'three') });
    expect(findActiveVersion([larger], current)).toBeNull();

    /** A version that records no file lists leaves the current ones in place. */
    const unlisted = createVersion();
    expect(findActiveVersion([saved, unlisted], current)).toBe(unlisted);
  });

  describe('runtime, model, parameters, and restorable fields', () => {
    test('distinguishes versions that differ only in sdk_runtime', () => {
      const remoteA = createVersion({
        provider: 'openAI',
        model: 'a2a-alpha',
        sdk_runtime: { id: 'a2a-alpha', protocolVersion: 1 },
      });
      const local = createVersion({
        provider: 'openAI',
        model: 'gpt-4o',
      });
      const remoteB = createVersion({
        provider: 'openAI',
        model: 'a2a-beta',
        sdk_runtime: { id: 'a2a-beta', protocolVersion: 1 },
      });
      const versions = [remoteB, local, remoteA];

      expect(
        findActiveVersion(versions, createAgentState({ provider: 'openAI', model: 'gpt-4o' })),
      ).toBe(local);
      expect(
        findActiveVersion(
          versions,
          createAgentState({
            provider: 'openAI',
            model: 'a2a-alpha',
            sdk_runtime: { id: 'a2a-alpha', protocolVersion: 1 },
          }),
        ),
      ).toBe(remoteA);
    });

    test('distinguishes versions that differ only in model, provider, or model_parameters', () => {
      const v1 = createVersion({
        provider: 'openAI',
        model: 'gpt-4o-mini',
        model_parameters: { temperature: 0.2 },
      });
      const v2 = createVersion({
        provider: 'openAI',
        model: 'gpt-4o',
        model_parameters: { temperature: 0.2 },
      });
      const v3 = createVersion({
        provider: 'anthropic',
        model: 'gpt-4o',
        model_parameters: { temperature: 0.2 },
      });
      const v4 = createVersion({
        provider: 'anthropic',
        model: 'gpt-4o',
        model_parameters: { temperature: 0.8 },
      });
      const versions = [v4, v3, v2, v1];

      expect(
        findActiveVersion(
          versions,
          createAgentState({
            provider: 'openAI',
            model: 'gpt-4o-mini',
            model_parameters: { temperature: 0.2 },
          }),
        ),
      ).toBe(v1);
      expect(
        findActiveVersion(
          versions,
          createAgentState({
            provider: 'openAI',
            model: 'gpt-4o',
            model_parameters: { temperature: 0.2 },
          }),
        ),
      ).toBe(v2);
      expect(
        findActiveVersion(
          versions,
          createAgentState({
            provider: 'anthropic',
            model: 'gpt-4o',
            model_parameters: { temperature: 0.2 },
          }),
        ),
      ).toBe(v3);
    });

    test('distinguishes empty model_parameters from non-empty ones while keeping old versions matching', () => {
      const withoutParams = createVersion({ provider: 'openAI', model: 'gpt-4o' });
      const withParams = createVersion({
        provider: 'openAI',
        model: 'gpt-4o',
        model_parameters: { temperature: 0.7 },
      });

      expect(
        findActiveVersion(
          [withParams, withoutParams],
          createAgentState({ provider: 'openAI', model: 'gpt-4o', model_parameters: {} }),
        ),
      ).toBe(withoutParams);
      expect(
        findActiveVersion(
          [withParams, withoutParams],
          createAgentState({
            provider: 'openAI',
            model: 'gpt-4o',
            model_parameters: { temperature: 0.7 },
          }),
        ),
      ).toBe(withParams);
    });

    test('old versions without newer fields still match a current local agent', () => {
      const legacy = createVersion();
      const current = createAgentState({
        provider: 'openAI',
        model: 'gpt-4o',
        model_parameters: {},
        sdk_runtime: null,
        category: 'general',
        text_only: false,
        allow_parameter_overrides: null,
        allow_caller_instructions: null,
        memory_access: null,
        code_environment_ids: [],
        code_additional_workspace_ids: [],
      });
      expect(findActiveVersion([legacy], current)).toBe(legacy);
    });

    test('distinguishes other restorable fields such as text_only, recursion_limit, and subagents', () => {
      const base = createVersion({
        provider: 'openAI',
        model: 'gpt-4o',
        recursion_limit: 25,
        text_only: false,
      });
      const tuned = createVersion({
        provider: 'openAI',
        model: 'gpt-4o',
        recursion_limit: 40,
        text_only: true,
      });
      expect(
        findActiveVersion(
          [tuned, base],
          createAgentState({
            provider: 'openAI',
            model: 'gpt-4o',
            recursion_limit: 25,
            text_only: false,
          }),
        ),
      ).toBe(base);
    });

    test('matches S3 avatars whose presigned query string refreshed without a new version', () => {
      const version = createVersion({
        avatar: {
          source: 's3',
          filepath: 'https://bucket.example.com/avatars/a.png?X-Amz-Signature=old',
        },
      });
      const refreshed = createAgentState({
        avatar: {
          source: 's3',
          filepath: 'https://bucket.example.com/avatars/a.png?X-Amz-Signature=new',
        },
      });
      const replaced = createAgentState({
        avatar: {
          source: 's3',
          filepath: 'https://bucket.example.com/avatars/b.png?X-Amz-Signature=new',
        },
      });

      expect(findActiveVersion([version], refreshed)).toBe(version);
      expect(findActiveVersion([version], replaced)).toBeNull();

      const localOne = createVersion({
        avatar: { source: 'local', filepath: '/images/avatar?id=one' },
      });
      const localTwo = createAgentState({
        avatar: { source: 'local', filepath: '/images/avatar?id=two' },
      });
      expect(findActiveVersion([localOne], localTwo)).toBeNull();
    });

    test('does not mark v0 without actions as current while currentAgent still has actions', () => {
      const v0 = createVersion({ tools: [] });
      const v1 = createVersion({
        tools: ['ping_action_api---example---com'],
        actions: ['api---example---com_action_act1'],
      });

      expect(
        findActiveVersion(
          [v1, v0],
          createAgentState({
            tools: [],
            actions: ['api---example---com_action_act1'],
          }),
        ),
      ).toBeNull();
      expect(
        findActiveVersion(
          [v1, v0],
          createAgentState({
            tools: [],
          }),
        ),
      ).toBe(v0);
    });

    test.each([
      ['recursion_limit', 40],
      ['skills', ['skill-1']],
      ['skills_enabled', true],
      ['tool_kwargs', [{ name: 'k' }]],
      ['hide_sequential_outputs', true],
      ['end_after_tools', true],
      ['stateful_code_sessions', true],
      ['stateful_code_environment', 'agent-user'],
      ['agent_ids', ['agent-child']],
      ['conversation_starters', ['Hi']],
      ['category', 'finance'],
      ['support_contact', { name: 'Help', email: 'help@example.com' }],
      ['tool_options', { web_search: { defer_loading: true } }],
      ['subagents', { enabled: true, agent_ids: ['sub-1'] }],
      ['memory_scope', 'agent'],
    ])(
      'does not mark a minimal v0 without %s as current while currentAgent sets it',
      (field, value) => {
        const v0 = createVersion();
        expect(findActiveVersion([v0], createAgentState({ [field]: value }))).toBeNull();
        expect(findActiveVersion([v0], createAgentState())).toBe(v0);
      },
    );

    test('still marks a minimal v0 without avatar as current when currentAgent has an uploaded avatar', () => {
      const v0 = createVersion();
      expect(
        findActiveVersion(
          [v0],
          createAgentState({ avatar: { source: 'local', filepath: '/images/avatar.png' } }),
        ),
      ).toBe(v0);
    });
  });
});
