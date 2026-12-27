import { z } from 'zod';
import { MAX_SUBAGENTS, MemoryAccess, setMaxSubagents } from 'librechat-data-provider';
import {
  agentManagementCreateSchema,
  agentManagementDeleteResponseSchema,
  agentManagementListResponseSchema,
  agentManagementListSchema,
  agentManagementResponseSchema,
  agentManagementUpdateSchema,
  mapAgentManagementError,
  projectAgentManagementListResponse,
  projectAgentManagementResponse,
} from './management';

const timestamps = {
  createdAt: new Date('2026-09-01T10:00:00.000Z'),
  updatedAt: new Date('2026-09-02T10:00:00.000Z'),
};

const persistedAgent = {
  _id: '64da00000000000000000001',
  id: 'agent_public_id',
  tenantId: 'tenant-secret',
  author: 'user-secret',
  credentials: { apiKey: 'secret' },
  versions: [{}, {}],
  mcpServerNames: ['private-routing-name'],
  is_promoted: true,
  name: 'Researcher',
  description: 'Finds primary sources',
  instructions: 'Be precise',
  provider: 'openAI',
  model: 'gpt-5',
  model_parameters: { temperature: 0.2 },
  tools: ['web_search'],
  skills: ['64da00000000000000000002'],
  conversation_starters: ['Research this'],
  ...timestamps,
};

describe('Agent Management contract', () => {
  it.each([
    { ['q' + '_mcp_z'.repeat(4000)]: { approval_mode: 'ask' as const } },
    Object.fromEntries(
      Array.from({ length: 1025 }, (_, i) => [`${i}`, { approval_mode: 'ask' as const }]),
    ),
    Object.fromEntries(
      Array.from({ length: 129 }, (_, i) => [
        `${i}`.padEnd(256, 'é'),
        { approval_mode: 'ask' as const },
      ]),
    ),
  ])('preserves over-limit legacy options in responses while rejecting writes', (tool_options) => {
    const response = projectAgentManagementResponse({ ...persistedAgent, tool_options });
    expect(response.tool_options).toEqual(tool_options);
    const page = projectAgentManagementListResponse({
      data: [{ ...persistedAgent, tool_options }],
      has_more: false,
      after: null,
    });
    expect(page.data[0].tool_options).toEqual(tool_options);
    expect(
      agentManagementCreateSchema.safeParse({ provider: 'openAI', model: 'gpt-5', tool_options })
        .success,
    ).toBe(false);
    expect(agentManagementUpdateSchema.safeParse({ tool_options }).success).toBe(false);
  });

  it('preserves repository instruction mode through API updates and response projection', () => {
    for (const mode of ['prefer', 'defer', 'off'] as const) {
      expect(agentManagementUpdateSchema.parse({ repositoryInstructions: mode })).toEqual({
        repositoryInstructions: mode,
      });
      expect(
        projectAgentManagementResponse({ ...persistedAgent, repositoryInstructions: mode })
          .repositoryInstructions,
      ).toBe(mode);
    }
    expect(
      agentManagementUpdateSchema.safeParse({ repositoryInstructions: 'allow-all' }).success,
    ).toBe(false);
  });
  it('round-trips what the agent does with memories', () => {
    for (const memory_access of [MemoryAccess.read, MemoryAccess.none]) {
      expect(agentManagementUpdateSchema.parse({ memory_access })).toEqual({ memory_access });
      expect(
        projectAgentManagementResponse({ ...persistedAgent, memory_access }).memory_access,
      ).toBe(memory_access);
    }
    expect(agentManagementUpdateSchema.safeParse({ memory_access: 'edit' }).success).toBe(false);
  });

  describe('inputs', () => {
    it('round-trips the explicit machine allowlist through management create, update and response', () => {
      const code_environment_ids = ['machine-a', 'machine-b'];
      expect(
        agentManagementCreateSchema.parse({
          provider: 'openAI',
          model: 'gpt-5',
          code_environment_ids,
        }),
      ).toMatchObject({ code_environment_ids });
      expect(agentManagementUpdateSchema.parse({ code_environment_ids: [] })).toEqual({
        code_environment_ids: [],
      });
      expect(
        projectAgentManagementResponse({ ...persistedAgent, code_environment_ids })
          .code_environment_ids,
      ).toEqual(code_environment_ids);
    });
    it('keeps create and update fields aligned with the browser Agent validators', () => {
      expect(
        agentManagementCreateSchema.parse({
          provider: 'openAI',
          model: 'gpt-5',
          name: 'Researcher',
          stateful_code_environment: 'agent-user',
          git_identity: { name: 'LibreChat Agent', email: 'agent@example.com' },
          subagents: { enabled: true, allowSelf: true, agent_ids: [] },
        }),
      ).toMatchObject({ provider: 'openAI', model: 'gpt-5', tools: [] });

      expect(
        agentManagementUpdateSchema.parse({
          instructions: 'Updated',
          model_parameters: { temperature: 0.1 },
          code_environment_id: null,
          git_identity: { name: 'LibreChat Agent', email: 'agent@example.com' },
        }),
      ).toEqual({
        instructions: 'Updated',
        model_parameters: { temperature: 0.1 },
        code_environment_id: null,
        git_identity: { name: 'LibreChat Agent', email: 'agent@example.com' },
      });
    });

    it.each([agentManagementCreateSchema, agentManagementUpdateSchema])(
      'rejects unknown and read-only fields',
      (schema) => {
        const base =
          schema === agentManagementCreateSchema ? { provider: 'openAI', model: 'gpt-5' } : {};
        expect(schema.safeParse({ ...base, _id: '64da00000000000000000001' }).success).toBe(false);
        expect(schema.safeParse({ ...base, id: 'agent_forged' }).success).toBe(false);
        expect(schema.safeParse({ ...base, tenantId: 'tenant_forged' }).success).toBe(false);
        expect(schema.safeParse({ ...base, credentials: { apiKey: 'secret' } }).success).toBe(
          false,
        );
        expect(schema.safeParse({ ...base, versions: [] }).success).toBe(false);
      },
    );

    it.each([agentManagementCreateSchema, agentManagementUpdateSchema])(
      'rejects instructionsPrompt — the Builder-only prompt-group link is not a Management API field',
      (schema) => {
        const base =
          schema === agentManagementCreateSchema ? { provider: 'openAI', model: 'gpt-5' } : {};
        expect(
          schema.safeParse({
            ...base,
            instructionsPrompt: {
              source: 'native',
              groupId: '64da00000000000000000001',
              selection: { type: 'production' },
            },
          }).success,
        ).toBe(false);
        expect(schema.safeParse({ ...base, instructionsPrompt: null }).success).toBe(false);
      },
    );

    it('rejects a null model before Agent creation reaches persistence', () => {
      expect(
        agentManagementCreateSchema.safeParse({ provider: 'openAI', model: null }).success,
      ).toBe(false);
    });

    it('rejects an empty provider or model on create instead of failing at persistence', () => {
      const valid = { provider: 'openAI', model: 'gpt-5' };
      expect(agentManagementCreateSchema.safeParse(valid).success).toBe(true);
      expect(agentManagementCreateSchema.safeParse({ ...valid, provider: '' }).success).toBe(false);
      expect(agentManagementCreateSchema.safeParse({ ...valid, model: '' }).success).toBe(false);
    });

    it('rejects an empty provider or model on update while a patch that omits them stays valid', () => {
      expect(agentManagementUpdateSchema.safeParse({ provider: '' }).success).toBe(false);
      expect(agentManagementUpdateSchema.safeParse({ model: '' }).success).toBe(false);
      expect(agentManagementUpdateSchema.parse({ name: 'Renamed' })).toEqual({ name: 'Renamed' });
    });

    it.each([
      { name: null },
      { description: null },
      { instructions: null },
      { model: null },
      { avatar: { filepath: 'avatars/replacement.png', source: 'local' } },
    ])('rejects update values the browser update flow cannot apply: %p', (update) => {
      expect(agentManagementUpdateSchema.safeParse(update).success).toBe(false);
    });

    it('accepts the explicitly supported update clears', () => {
      expect(
        agentManagementUpdateSchema.parse({ avatar: null, code_environment_id: null }),
      ).toEqual({ avatar: null, code_environment_id: null });
    });
  });

  describe('pagination', () => {
    const cursor = Buffer.from(
      JSON.stringify({
        updatedAt: '2026-09-02T10:00:00.000Z',
        _id: '64da00000000000000000001',
      }),
    ).toString('base64');

    it('normalizes a bounded limit and accepts the opaque database cursor', () => {
      expect(agentManagementListSchema.parse({ limit: '25', cursor })).toEqual({
        limit: 25,
        cursor,
      });
      expect(agentManagementListSchema.parse({})).toEqual({ limit: 20 });
    });

    it.each([
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { cursor: 'not-a-cursor' },
      {
        cursor: Buffer.from(JSON.stringify({ updatedAt: 'nope', _id: 'nope' })).toString('base64'),
      },
      { search: 'unsupported' },
    ])('rejects invalid list input %#', (input) => {
      expect(agentManagementListSchema.safeParse(input).success).toBe(false);
    });

    it('projects every list item and emits only a usable next cursor', () => {
      const response = projectAgentManagementListResponse({
        data: [persistedAgent],
        has_more: true,
        after: cursor,
      });

      expect(agentManagementListResponseSchema.parse(response)).toEqual(response);
      expect(response).toMatchObject({
        object: 'list',
        first_id: 'agent_public_id',
        last_id: 'agent_public_id',
        has_more: true,
        after: cursor,
      });
      expect(
        projectAgentManagementListResponse({ data: [], has_more: false, after: cursor }),
      ).toEqual({
        object: 'list',
        data: [],
        first_id: null,
        last_id: null,
        has_more: false,
        after: null,
      });

      expect(
        agentManagementListResponseSchema.safeParse({
          ...response,
          has_more: true,
          after: null,
        }).success,
      ).toBe(false);
    });
  });

  describe('responses', () => {
    it('validates the minimal deletion tombstone', () => {
      expect(
        agentManagementDeleteResponseSchema.parse({ id: 'agent_public_id', deleted: true }),
      ).toEqual({ id: 'agent_public_id', deleted: true });
      expect(
        agentManagementDeleteResponseSchema.safeParse({
          id: 'agent_public_id',
          deleted: true,
          tenantId: 'tenant-secret',
        }).success,
      ).toBe(false);
    });

    it('says whose key each tool uses, as it was written', () => {
      const tool_keys = { flux: 'agent' as const, web_search: 'user' as const };
      const { tool_keys: written } = agentManagementUpdateSchema.parse({ tool_keys });
      const response = projectAgentManagementResponse({ ...persistedAgent, tool_keys: written });
      expect(response.tool_keys).toEqual(tool_keys);
      expect(
        projectAgentManagementListResponse({ data: [response], has_more: false }).data[0].tool_keys,
      ).toEqual(tool_keys);
    });

    it('allowlists supported configuration and stable metadata', () => {
      const response = projectAgentManagementResponse(persistedAgent);

      expect(agentManagementResponseSchema.parse(response)).toEqual(response);
      expect(response).toMatchObject({
        id: 'agent_public_id',
        version: 2,
        createdAt: '2026-09-01T10:00:00.000Z',
        updatedAt: '2026-09-02T10:00:00.000Z',
        name: 'Researcher',
        provider: 'openAI',
        model: 'gpt-5',
      });
      expect(response).not.toHaveProperty('_id');
      expect(response).not.toHaveProperty('tenantId');
      expect(response).not.toHaveProperty('author');
      expect(response).not.toHaveProperty('credentials');
      expect(response).not.toHaveProperty('versions');
      expect(response).not.toHaveProperty('mcpServerNames');
      expect(response).not.toHaveProperty('is_promoted');
    });

    it('never returns instructionsPrompt — the Builder-only prompt-group link is not a Management API field', () => {
      // The projection source type has no `instructionsPrompt` field (see the note above
      // `agentManagementCreateSchema`); the cast simulates a stored document that still
      // carries the Builder's own link, to prove the allowlist drops it regardless.
      const response = projectAgentManagementResponse({
        ...persistedAgent,
        instructionsPrompt: {
          source: 'native',
          groupId: '64da00000000000000000001',
          selection: { type: 'production' },
        },
      } as Record<string, unknown> as typeof persistedAgent);

      expect(response).not.toHaveProperty('instructionsPrompt');
      expect(agentManagementResponseSchema.parse(response)).toEqual(response);
      expect(
        agentManagementResponseSchema.safeParse({
          ...response,
          instructionsPrompt: { source: 'native', restricted: true },
        }).success,
      ).toBe(false);
    });

    it('omits legacy string avatars that are not part of the management contract', () => {
      const response = projectAgentManagementResponse({
        ...persistedAgent,
        avatar: 'https://example.com/legacy-avatar.png',
      });

      expect(JSON.parse(JSON.stringify(response))).not.toHaveProperty('avatar');
      expect(agentManagementResponseSchema.parse(response)).toEqual(response);
    });

    it('does not apply the current request admission limit to persisted subagents', () => {
      const subagents = {
        enabled: true,
        agent_ids: Array.from({ length: MAX_SUBAGENTS }, (_, index) => `agent_${index}`),
      };

      setMaxSubagents(1);
      try {
        expect(agentManagementUpdateSchema.safeParse({ subagents }).success).toBe(false);
        expect(projectAgentManagementResponse({ ...persistedAgent, subagents }).subagents).toEqual(
          subagents,
        );
      } finally {
        setMaxSubagents(undefined);
      }
    });
  });

  describe('errors', () => {
    it.each([
      ['not_found', 404, 'Agent not found'],
      ['permission_denied', 403, 'Permission denied'],
      ['internal_error', 500, 'Internal server error'],
    ] as const)('maps %s without leaking an internal error', (code, status, message) => {
      expect(mapAgentManagementError(code, new Error('database password leaked'))).toEqual({
        status,
        body: { error: { code, message } },
      });
    });

    it('maps validation issues to safe paths and messages', () => {
      const validation = z.object({ limit: z.number().max(100) }).safeParse({ limit: 101 });
      if (validation.success) {
        throw new Error('Expected validation to fail');
      }

      expect(mapAgentManagementError('invalid_request', validation.error)).toMatchObject({
        status: 400,
        body: {
          error: {
            code: 'invalid_request',
            message: 'Invalid request',
            details: [{ path: ['limit'] }],
          },
        },
      });
    });
  });
});

describe('graph team management contract parity', () => {
  const team = {
    type: 'review',
    name: 'Review',
    description: 'Review work',
    agent_ids: ['member'],
    edges: [],
    entry_agent_id: 'member',
    result_agent_id: 'member',
  };
  const cases = [undefined, false, true].flatMap((graphsEnabled) =>
    [false, true].flatMap((enabled) =>
      [false, true].map((shareFiles) => ({ graphsEnabled, enabled, shareFiles })),
    ),
  );
  it.each(cases)(
    'preserves saved graph choices through every public schema: %j',
    ({ graphsEnabled, enabled, shareFiles }) => {
      const subagents = {
        enabled,
        ...(graphsEnabled != null && { graphsEnabled }),
        allowSelf: false,
        shareFiles,
        agent_ids: [],
        graphs: [team],
      };
      const created = agentManagementCreateSchema.parse({
        provider: 'openAI',
        model: 'gpt-5',
        subagents,
      });
      const updated = agentManagementUpdateSchema.parse({ subagents });
      expect(created.subagents).toEqual(subagents);
      expect(updated.subagents).toEqual(subagents);
      const saved = { ...persistedAgent, subagents };
      const response = projectAgentManagementResponse(saved);
      expect(response.subagents).toEqual(subagents);
      expect(agentManagementResponseSchema.parse(response).subagents).toEqual(subagents);
      const list = projectAgentManagementListResponse({
        data: [saved],
        has_more: false,
        after: null,
      });
      expect(agentManagementListResponseSchema.parse(list).data[0].subagents).toEqual(subagents);
      expect(response).not.toHaveProperty('credentials');
      expect(response).not.toHaveProperty('author');
      expect(response).not.toHaveProperty('tenantId');
    },
  );

  it('keeps strict output rejection for unknown nested fields', () => {
    const source = {
      ...persistedAgent,
      subagents: { enabled: false, graphsEnabled: false, internalRuntime: 'private' },
    };
    expect(() => projectAgentManagementResponse(source)).toThrow(z.ZodError);
  });
});
