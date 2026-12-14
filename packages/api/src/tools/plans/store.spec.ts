import { ChatOpenAI } from '@langchain/openai';
import type { PlanStoreMethods } from '@librechat/data-schemas';
import { createPlanStoreTools, PLAN_TOOL_NAMES, PlanToolName } from './store';

const scope = { tenantId: 'aslan', ownerId: 'user-a' };

function success(value: unknown) {
  return { ok: true as const, value };
}

function makeStore() {
  return {
    createMissionPlan: jest.fn(async () => success({ missionPlanId: 'plan-1', version: 1 })),
    getMissionPlan: jest.fn(async () => success({ missionPlanId: 'plan-1', cards: [] })),
    listMissionPlans: jest.fn(async () => success({ items: [], nextCursor: null })),
    updateMissionPlan: jest.fn(async () => success({ missionPlanId: 'plan-1', version: 2 })),
    deleteMissionPlan: jest.fn(async () => success({ missionPlanId: 'plan-1', deletedAt: 'now' })),
    createPersonaCards: jest.fn(async () => success([{ personaId: 'persona-1' }])),
    getPersonaCard: jest.fn(async () => success({ personaId: 'persona-1' })),
    listPersonaCards: jest.fn(async () => success({ items: [], nextCursor: null })),
    updatePersonaCard: jest.fn(async () => success({ personaId: 'persona-1', version: 2 })),
    deletePersonaCard: jest.fn(async () => success({ personaId: 'persona-1', deletedAt: 'now' })),
  };
}

function card() {
  return {
    handle: 'maya',
    name: 'Maya',
    age: 29,
    occupation: 'IT technician',
    location: 'Tacoma',
    interests: ['budget PCs'],
    avoids: ['politics'],
    engagement_archetype: 'commenter',
    active_hours: 'evenings',
    vibe: 'patient',
    details: null,
    verification: { status: 'uncorroborated', evidence: [], assumptions: ['fiction'] },
  };
}

describe('plan store tools', () => {
  let methods: ReturnType<typeof makeStore>;
  let tools: ReturnType<typeof createPlanStoreTools>;

  beforeEach(() => {
    methods = makeStore();
    tools = createPlanStoreTools({ store: methods as unknown as PlanStoreMethods, scope });
  });

  it('creates a mission plan with request-derived scope', async () => {
    const input = {
      title: 'GPU safety',
      endGoal: 'Warn buyers',
      contentMarkdown: '# Plan',
      status: 'draft',
    };
    const result = JSON.parse(await tools[0].invoke(input));
    expect(result.ok).toBe(true);
    expect(methods.createMissionPlan).toHaveBeenCalledWith(scope, input);
  });

  it('uses the current artifact Markdown for mission writes when available', async () => {
    const loadMissionMarkdown = jest.fn(async () => '# Exact artifact\n\nDo not rewrite.');
    tools = createPlanStoreTools({
      store: methods as unknown as PlanStoreMethods,
      scope,
      loadMissionMarkdown,
    });

    await tools[0].invoke({
      title: 'GPU safety',
      endGoal: 'Warn buyers',
      contentMarkdown: '# Copy',
    });
    expect(methods.createMissionPlan).toHaveBeenCalledWith(scope, {
      title: 'GPU safety',
      endGoal: 'Warn buyers',
      contentMarkdown: '# Exact artifact\n\nDo not rewrite.',
      status: 'draft',
    });

    await tools[3].invoke({
      missionPlanId: 'plan-1',
      version: 2,
      patch: { contentMarkdown: '# Changed by the model' },
    });
    expect(methods.updateMissionPlan).toHaveBeenCalledWith(scope, 'plan-1', 2, {
      contentMarkdown: '# Exact artifact\n\nDo not rewrite.',
    });
  });

  it('gets a mission with linked cards', async () => {
    await tools[1].invoke({ missionPlanId: 'plan-1', includeCards: true });
    expect(methods.getMissionPlan).toHaveBeenCalledWith(scope, 'plan-1', true);
  });

  it('lists missions with filters', async () => {
    await tools[2].invoke({ status: 'approved', titleContains: 'GPU', limit: 10 });
    expect(methods.listMissionPlans).toHaveBeenCalledWith(scope, {
      status: 'approved',
      titleContains: 'GPU',
      limit: 10,
    });
  });

  it('updates and deletes a mission with versions', async () => {
    await tools[3].invoke({ missionPlanId: 'plan-1', version: 2, patch: { title: 'Updated' } });
    expect(methods.updateMissionPlan).toHaveBeenCalledWith(scope, 'plan-1', 2, {
      title: 'Updated',
    });
    await tools[4].invoke({ missionPlanId: 'plan-1', version: 2 });
    expect(methods.deleteMissionPlan).toHaveBeenCalledWith(scope, 'plan-1', 2);
  });

  it('forwards supplied persona IDs when creating linked cards', async () => {
    const supplied = { ...card(), personaId: 'id_Maya.primary-01' };
    await tools[5].invoke({
      missionPlanId: 'plan-1',
      cards: [supplied],
      idempotencyKey: 'batch-1',
    });
    expect(methods.createPersonaCards).toHaveBeenCalledWith(scope, 'plan-1', [supplied], 'batch-1');
  });

  it('creates and lists standalone cards without a mission ID', async () => {
    await tools[5].invoke({ cards: [card()], idempotencyKey: 'standalone-1' });
    expect(methods.createPersonaCards).toHaveBeenCalledWith(scope, null, [card()], 'standalone-1');

    await tools[7].invoke({ standalone: true, limit: 5 });
    expect(methods.listPersonaCards).toHaveBeenCalledWith(scope, undefined, {
      standalone: true,
      limit: 5,
    });
  });

  it('gets and lists persona cards', async () => {
    await tools[6].invoke({ personaId: 'persona-1' });
    expect(methods.getPersonaCard).toHaveBeenCalledWith(scope, 'persona-1');
    await tools[7].invoke({ missionPlanId: 'plan-1', limit: 5 });
    expect(methods.listPersonaCards).toHaveBeenCalledWith(scope, 'plan-1', { limit: 5 });
  });

  it('updates and deletes a persona card with versions', async () => {
    await tools[8].invoke({ personaId: 'persona-1', version: 3, patch: { occupation: 'Teacher' } });
    expect(methods.updatePersonaCard).toHaveBeenCalledWith(scope, 'persona-1', 3, {
      occupation: 'Teacher',
    });
    await tools[9].invoke({ personaId: 'persona-1', version: 3 });
    expect(methods.deletePersonaCard).toHaveBeenCalledWith(scope, 'persona-1', 3);
  });

  it('rejects invalid create IDs and personaId in card patches', async () => {
    await expect(
      tools[5].invoke({ cards: [{ ...card(), personaId: 'id/with/slashes' }] }),
    ).rejects.toThrow();
    await expect(
      tools[8].invoke({
        personaId: 'persona-1',
        version: 3,
        patch: { personaId: 'replacement' },
      }),
    ).rejects.toThrow();
    expect(methods.createPersonaCards).not.toHaveBeenCalled();
    expect(methods.updatePersonaCard).not.toHaveBeenCalled();
  });

  it('returns a safe store_unavailable error for operational failures', async () => {
    methods.createMissionPlan.mockRejectedValueOnce(new Error('database detail'));
    const result = JSON.parse(
      await tools[0].invoke({ title: 'GPU safety', endGoal: 'Warn', contentMarkdown: '# Plan' }),
    );
    expect(result).toEqual({ ok: false, error: { code: 'store_unavailable' } });
    expect(JSON.stringify(result)).not.toContain('database detail');
  });

  it('emits strict on every outgoing tool definition', () => {
    const model = new ChatOpenAI({
      apiKey: 'test',
      model: 'ergo',
      supportsStrictToolCalling: true,
    });
    const bound = model.bindTools(tools);
    const options = (
      bound as unknown as {
        defaultOptions: {
          tools: Array<{
            function: { name: string; strict?: boolean; parameters: Record<string, unknown> };
          }>;
        };
      }
    ).defaultOptions;

    expect(options.tools).toHaveLength(PLAN_TOOL_NAMES.length);
    expect(options.tools.map((tool) => tool.function.name).sort()).toEqual(
      [...PLAN_TOOL_NAMES].sort(),
    );
    for (const tool of options.tools) {
      expect(tool.function.strict).toBe(true);
      expect(tool.function.parameters.strict).toBeUndefined();
    }
    expect(
      options.tools.some((tool) => tool.function.name === PlanToolName.createPersonaCards),
    ).toBe(true);
  });
});
