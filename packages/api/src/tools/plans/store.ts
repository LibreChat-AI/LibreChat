import { z } from 'zod';
import { tool } from '@librechat/agents/langchain/tools';
import type { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import type { PlanStoreMethods, Scope } from '@librechat/data-schemas';
import type { MissionMarkdownLoader } from './artifact';
import { toToolParameters } from '../schema';

export const PlanToolName = {
  createMissionPlan: 'create_mission_plan',
  getMissionPlan: 'get_mission_plan',
  listMissionPlans: 'list_mission_plans',
  updateMissionPlan: 'update_mission_plan',
  deleteMissionPlan: 'delete_mission_plan',
  createPersonaCards: 'create_persona_cards',
  getPersonaCard: 'get_persona_card',
  listPersonaCards: 'list_persona_cards',
  updatePersonaCard: 'update_persona_card',
  deletePersonaCard: 'delete_persona_card',
} as const;

export const PLAN_TOOL_NAMES: Array<(typeof PlanToolName)[keyof typeof PlanToolName]> =
  Object.values(PlanToolName);

export const planToolDescriptions: Record<string, string> = {
  create_mission_plan:
    'Persist a mission plan and return its ID and version. contentMarkdown must be the complete Markdown text, never an artifact link, path, or reference. Pass it once without repeating sections and keep the complete arguments below 60 KB.',
  get_mission_plan: 'Retrieve one mission plan, optionally including linked persona cards.',
  list_mission_plans:
    'List visible mission plans with optional status, title, and pagination filters.',
  update_mission_plan: 'Modify a mission plan using its current version.',
  delete_mission_plan: 'Soft-delete a mission plan when it has no active linked cards.',
  create_persona_cards:
    'Validate and persist PersonaCards, using each supplied personaId or generating one when omitted. Optionally link cards to a mission plan; standalone cards omit missionPlanId.',
  get_persona_card: 'Retrieve one PersonaCard by ID.',
  list_persona_cards:
    'List active PersonaCards linked to a mission plan or standalone cards with standalone: true.',
  update_persona_card: 'Modify allowed PersonaCard fields using the current version.',
  delete_persona_card: 'Soft-delete one PersonaCard using its current version.',
};

const id = z.string().min(1);
const personaId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/);
const version = z.number().int().min(1);
const idempotencyKey = z.string().min(1).optional();
const pagination = {
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).optional(),
};

const missionInput = z
  .object({
    title: z.string().min(1),
    endGoal: z.string().min(1),
    contentMarkdown: z.string().min(1),
    status: z.enum(['draft', 'approved', 'archived']).default('draft'),
    idempotencyKey,
  })
  .strict();

const missionPatch = z
  .object({
    title: z.string().min(1).optional(),
    endGoal: z.string().min(1).optional(),
    contentMarkdown: z.string().min(1).optional(),
    status: z.enum(['draft', 'approved', 'archived']).optional(),
  })
  .strict();

const verification = z
  .object({
    status: z.enum(['corroborated', 'mixed', 'uncorroborated']),
    evidence: z.array(
      z
        .object({
          claim: z.string().min(1),
          sources: z.array(z.string().url()),
        })
        .strict(),
    ),
    assumptions: z.array(z.string().min(1)),
  })
  .strict();

const cardInput = z
  .object({
    handle: z.string().min(1),
    name: z.string().min(1),
    age: z.number().int(),
    occupation: z.string().min(1),
    location: z.string().min(1),
    interests: z.array(z.string().min(1)).min(1),
    avoids: z.array(z.string().min(1)).min(1),
    engagement_archetype: z.string().min(1),
    active_hours: z.string().min(1),
    vibe: z.string().min(1),
    details: z.string().nullable(),
    verification,
  })
  .strict();

const createCardInput = cardInput.extend({ personaId: personaId.optional() }).strict();
const cardPatch = cardInput.partial().strict();

const schemas = {
  create_mission_plan: missionInput,
  get_mission_plan: z
    .object({ missionPlanId: id, includeCards: z.boolean().default(false) })
    .strict(),
  list_mission_plans: z
    .object({
      status: z.enum(['draft', 'approved', 'archived']).optional(),
      titleContains: z.string().min(1).optional(),
      ...pagination,
    })
    .strict(),
  update_mission_plan: z.object({ missionPlanId: id, version, patch: missionPatch }).strict(),
  delete_mission_plan: z.object({ missionPlanId: id, version }).strict(),
  create_persona_cards: z
    .object({
      missionPlanId: id.optional(),
      cards: z.array(createCardInput).min(1).max(8),
      idempotencyKey,
    })
    .strict(),
  get_persona_card: z.object({ personaId: id }).strict(),
  list_persona_cards: z
    .object({ missionPlanId: id.optional(), standalone: z.boolean().optional(), ...pagination })
    .strict(),
  update_persona_card: z.object({ personaId: id, version, patch: cardPatch }).strict(),
  delete_persona_card: z.object({ personaId: id, version }).strict(),
} as const;

export const planToolParameters: Record<string, Record<string, unknown>> = Object.fromEntries(
  Object.entries(schemas).map(([name, schema]) => [
    name,
    toToolParameters(schema) as Record<string, unknown>,
  ]),
);

function typed<T>(value: unknown): T {
  return value as T;
}

type ToolName = keyof typeof schemas;
type Input<T extends ToolName> = z.input<(typeof schemas)[T]>;

type Definition<T extends ToolName> = {
  name: T;
  description: string;
  schema: (typeof schemas)[T];
  handle: (input: Input<T>, store: PlanStoreMethods, scope: Scope) => Promise<unknown>;
};

function createTool<T extends ToolName>(
  { name, description, schema, handle }: Definition<T>,
  store: PlanStoreMethods,
  scope: Scope,
): DynamicStructuredTool {
  return tool(
    async (input) => {
      try {
        const result = await handle(input as Input<T>, store, scope);
        return JSON.stringify(result);
      } catch {
        return JSON.stringify({ ok: false, error: { code: 'store_unavailable' } });
      }
    },
    { name, description, schema },
  );
}

export function createPlanStoreTools({
  store,
  scope,
  loadMissionMarkdown,
}: {
  store: PlanStoreMethods;
  scope: Scope;
  loadMissionMarkdown?: MissionMarkdownLoader;
}): DynamicStructuredTool[] {
  const definitions: Definition<ToolName>[] = [
    {
      name: PlanToolName.createMissionPlan,
      description:
        'Persist a mission plan and return its ID and version. contentMarkdown must be the complete Markdown text, never an artifact link, path, or reference. Pass it once without repeating sections and keep the complete arguments below 60 KB.',
      schema: schemas.create_mission_plan,
      handle: async (input, methods, requestScope) => {
        const mission = typed<Input<'create_mission_plan'>>(input);
        const contentMarkdown = await loadMissionMarkdown?.();
        return methods.createMissionPlan(requestScope, {
          ...mission,
          ...(contentMarkdown !== undefined ? { contentMarkdown } : {}),
        });
      },
    },
    {
      name: PlanToolName.getMissionPlan,
      description: 'Retrieve one mission plan, optionally including linked persona cards.',
      schema: schemas.get_mission_plan,
      handle: (input, methods, requestScope) => {
        const { missionPlanId, includeCards } = typed<Input<'get_mission_plan'>>(input);
        return methods.getMissionPlan(requestScope, missionPlanId, includeCards);
      },
    },
    {
      name: PlanToolName.listMissionPlans,
      description:
        'List visible mission plans with optional status, title, and pagination filters.',
      schema: schemas.list_mission_plans,
      handle: (input, methods, requestScope) =>
        methods.listMissionPlans(requestScope, typed<Input<'list_mission_plans'>>(input)),
    },
    {
      name: PlanToolName.updateMissionPlan,
      description: 'Modify a mission plan using its current version.',
      schema: schemas.update_mission_plan,
      handle: async (input, methods, requestScope) => {
        const { missionPlanId, version, patch } = typed<Input<'update_mission_plan'>>(input);
        const contentMarkdown =
          patch.contentMarkdown === undefined ? undefined : await loadMissionMarkdown?.();
        return methods.updateMissionPlan(requestScope, missionPlanId, version, {
          ...patch,
          ...(contentMarkdown !== undefined ? { contentMarkdown } : {}),
        });
      },
    },
    {
      name: PlanToolName.deleteMissionPlan,
      description: 'Soft-delete a mission plan when it has no active linked cards.',
      schema: schemas.delete_mission_plan,
      handle: (input, methods, requestScope) => {
        const { missionPlanId, version } = typed<Input<'delete_mission_plan'>>(input);
        return methods.deleteMissionPlan(requestScope, missionPlanId, version);
      },
    },
    {
      name: PlanToolName.createPersonaCards,
      description:
        'Validate and persist PersonaCards, using each supplied personaId or generating one when omitted. Optionally link cards to a mission plan; standalone cards omit missionPlanId.',
      schema: schemas.create_persona_cards,
      handle: (input, methods, requestScope) => {
        const { missionPlanId, cards, idempotencyKey } =
          typed<Input<'create_persona_cards'>>(input);
        return methods.createPersonaCards(
          requestScope,
          missionPlanId ?? null,
          cards,
          idempotencyKey,
        );
      },
    },
    {
      name: PlanToolName.getPersonaCard,
      description: 'Retrieve one PersonaCard by ID.',
      schema: schemas.get_persona_card,
      handle: (input, methods, requestScope) => {
        const { personaId } = typed<Input<'get_persona_card'>>(input);
        return methods.getPersonaCard(requestScope, personaId);
      },
    },
    {
      name: PlanToolName.listPersonaCards,
      description:
        'List active PersonaCards linked to a mission plan or standalone cards with standalone: true.',
      schema: schemas.list_persona_cards,
      handle: (input, methods, requestScope) => {
        const { missionPlanId, ...options } = typed<Input<'list_persona_cards'>>(input);
        return methods.listPersonaCards(requestScope, missionPlanId, options);
      },
    },
    {
      name: PlanToolName.updatePersonaCard,
      description: 'Modify allowed PersonaCard fields using the current version.',
      schema: schemas.update_persona_card,
      handle: (input, methods, requestScope) => {
        const { personaId, version, patch } = typed<Input<'update_persona_card'>>(input);
        return methods.updatePersonaCard(requestScope, personaId, version, patch);
      },
    },
    {
      name: PlanToolName.deletePersonaCard,
      description: 'Soft-delete one PersonaCard using its current version.',
      schema: schemas.delete_persona_card,
      handle: (input, methods, requestScope) => {
        const { personaId, version } = typed<Input<'delete_persona_card'>>(input);
        return methods.deletePersonaCard(requestScope, personaId, version);
      },
    },
  ];

  return definitions.map((definition) => createTool(definition, store, scope));
}
