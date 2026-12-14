import { randomUUID } from 'node:crypto';
import type {
  Page,
  Scope,
  StoreErrorCode,
  StoreResult,
  MissionPlanInput,
  MissionPlanPatch,
  MissionPlanRecord,
  PersonaCardCreateInput,
  PersonaCardInput,
  PersonaCardPatch,
  PersonaCardRecord,
} from '~/types/planStore';
import logger from '~/config/winston';

const CARD_FIELDS = [
  'handle',
  'name',
  'age',
  'occupation',
  'location',
  'interests',
  'avoids',
  'engagement_archetype',
  'active_hours',
  'vibe',
  'details',
  'verification',
] as const;

const MISSION_FIELDS = ['title', 'endGoal', 'contentMarkdown', 'status'] as const;
const PERSONA_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;

type ErrorDetails = {
  code: StoreErrorCode;
  path?: string;
  first?: number;
  duplicate?: number;
};

type ListOptions = {
  status?: MissionPlanRecord['status'];
  titleContains?: string;
  limit?: number;
  cursor?: string;
};

type Cursor = {
  updatedAt: string;
  id: string;
};

function failure<T>(details: ErrorDetails): StoreResult<T> {
  return { ok: false, error: details };
}

function lean<T>(value: unknown): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function encodeCursor(record: {
  updatedAt: string;
  missionPlanId?: string;
  personaId?: string;
}): string {
  const id = record.missionPlanId ?? record.personaId ?? '';
  return Buffer.from(JSON.stringify({ updatedAt: record.updatedAt, id }), 'utf8').toString(
    'base64',
  );
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as Cursor;
    if (typeof parsed.updatedAt !== 'string' || typeof parsed.id !== 'string') {
      throw new Error('Invalid cursor');
    }
    return parsed;
  } catch {
    throw new Error('Invalid cursor');
  }
}

function validLimit(value: number | undefined): number {
  const limit = value ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid limit');
  }
  return limit;
}

function validUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function validateCard(card: PersonaCardInput | PersonaCardRecord): ErrorDetails | null {
  for (const field of [
    'handle',
    'name',
    'occupation',
    'location',
    'engagement_archetype',
    'active_hours',
    'vibe',
  ] as const) {
    if (typeof card[field] !== 'string' || card[field].trim() === '') {
      return { code: 'validation_failed', path: field };
    }
  }
  if (!Number.isInteger(card.age)) {
    return { code: 'validation_failed', path: 'age' };
  }
  for (const field of ['interests', 'avoids'] as const) {
    if (!Array.isArray(card[field]) || card[field].length === 0) {
      return { code: 'validation_failed', path: field };
    }
    if (card[field].some((value) => typeof value !== 'string' || value.trim() === '')) {
      return { code: 'validation_failed', path: field };
    }
  }
  if (card.details !== null && typeof card.details !== 'string') {
    return { code: 'validation_failed', path: 'details' };
  }

  const verification = card.verification;
  if (
    verification == null ||
    !['corroborated', 'mixed', 'uncorroborated'].includes(verification.status)
  ) {
    return { code: 'validation_failed', path: 'verification.status' };
  }
  if (!Array.isArray(verification.evidence) || !Array.isArray(verification.assumptions)) {
    return { code: 'validation_failed', path: 'verification' };
  }
  for (const evidence of verification.evidence) {
    if (typeof evidence.claim !== 'string' || evidence.claim.trim() === '') {
      return { code: 'validation_failed', path: 'verification.evidence.claim' };
    }
    if (!Array.isArray(evidence.sources) || evidence.sources.some((source) => !validUrl(source))) {
      return { code: 'validation_failed', path: 'verification.evidence.sources' };
    }
  }
  if (verification.status !== 'uncorroborated') {
    const sourceCount = verification.evidence.flatMap((evidence) => evidence.sources).length;
    if (sourceCount === 0) {
      return { code: 'missing_evidence', path: 'verification' };
    }
  }
  return null;
}

function scoped(scope: Scope) {
  return { tenantId: scope.tenantId, ownerId: scope.ownerId };
}

function isArtifactReference(value: string): boolean {
  return /\^(?:file:)?artifact\//.test(value) || /^\s*(?:file:)?artifact\/\S+\s*$/.test(value);
}

function validateMission(input: MissionPlanInput | MissionPlanPatch): ErrorDetails | null {
  for (const field of ['title', 'endGoal', 'contentMarkdown'] as const) {
    if (
      input[field] !== undefined &&
      (typeof input[field] !== 'string' || input[field].trim() === '')
    ) {
      return { code: 'validation_failed', path: field };
    }
  }
  if (input.contentMarkdown !== undefined && isArtifactReference(input.contentMarkdown)) {
    return { code: 'validation_failed', path: 'contentMarkdown' };
  }
  if (input.status !== undefined && !['draft', 'approved', 'archived'].includes(input.status)) {
    return { code: 'validation_failed', path: 'status' };
  }
  return null;
}

export interface PlanStoreMethods {
  createMissionPlan(scope: Scope, input: MissionPlanInput): Promise<StoreResult<MissionPlanRecord>>;
  getMissionPlan(
    scope: Scope,
    missionPlanId: string,
    includeCards?: boolean,
  ): Promise<StoreResult<MissionPlanRecord & { cards?: PersonaCardRecord[] }>>;
  listMissionPlans(
    scope: Scope,
    options?: ListOptions,
  ): Promise<StoreResult<Page<MissionPlanRecord>>>;
  updateMissionPlan(
    scope: Scope,
    missionPlanId: string,
    version: number,
    patch: MissionPlanPatch,
  ): Promise<StoreResult<MissionPlanRecord>>;
  deleteMissionPlan(
    scope: Scope,
    missionPlanId: string,
    version: number,
  ): Promise<StoreResult<MissionPlanRecord>>;
  createPersonaCards(
    scope: Scope,
    missionPlanId: string | null,
    cards: PersonaCardCreateInput[],
    idempotencyKey?: string,
  ): Promise<StoreResult<PersonaCardRecord[]>>;
  getPersonaCard(scope: Scope, personaId: string): Promise<StoreResult<PersonaCardRecord>>;
  listPersonaCards(
    scope: Scope,
    missionPlanId: string | null | undefined,
    options?: { limit?: number; cursor?: string; standalone?: boolean },
  ): Promise<StoreResult<Page<PersonaCardRecord>>>;
  updatePersonaCard(
    scope: Scope,
    personaId: string,
    version: number,
    patch: PersonaCardPatch,
  ): Promise<StoreResult<PersonaCardRecord>>;
  deletePersonaCard(
    scope: Scope,
    personaId: string,
    version: number,
  ): Promise<StoreResult<PersonaCardRecord>>;
}

export function createPlanStoreMethods(mongoose: typeof import('mongoose')): PlanStoreMethods {
  /** Some server and CLI entry points create methods before registering their models. */
  const planModel = () => mongoose.models.MissionPlan;
  const cardModel = () => mongoose.models.PersonaCard;

  async function createMissionPlan(
    scope: Scope,
    input: MissionPlanInput,
  ): Promise<StoreResult<MissionPlanRecord>> {
    const invalid = validateMission(input);
    if (invalid) {
      return failure(invalid);
    }
    if (input.idempotencyKey) {
      const existing = await planModel()
        .findOne({
          ...scoped(scope),
          idempotencyKey: input.idempotencyKey,
        })
        .lean();
      if (existing) {
        const matches =
          existing.title === input.title &&
          existing.endGoal === input.endGoal &&
          existing.contentMarkdown === input.contentMarkdown &&
          existing.status === (input.status ?? 'draft');
        return matches
          ? { ok: true, value: lean<MissionPlanRecord>(existing) }
          : failure({ code: 'idempotency_conflict', path: 'idempotencyKey' });
      }
    }

    const created = await planModel().create({
      ...scoped(scope),
      ...input,
      missionPlanId: randomUUID(),
      status: input.status ?? 'draft',
      version: 1,
      deletedAt: null,
    });
    return { ok: true, value: lean<MissionPlanRecord>(created) };
  }

  async function getMissionPlan(
    scope: Scope,
    missionPlanId: string,
    includeCards = false,
  ): Promise<StoreResult<MissionPlanRecord & { cards?: PersonaCardRecord[] }>> {
    const plan = await planModel()
      .findOne({ ...scoped(scope), missionPlanId, deletedAt: null })
      .lean();
    if (!plan) {
      return failure({ code: 'not_found', path: 'missionPlanId' });
    }
    if (!includeCards) {
      return { ok: true, value: lean(plan) };
    }
    const cards = await cardModel()
      .find({
        ...scoped(scope),
        missionPlanId,
        deletedAt: null,
      })
      .sort({ createdAt: 1, personaId: 1 })
      .lean();
    return { ok: true, value: { ...lean(plan), cards: lean(cards) } };
  }

  async function listMissionPlans(
    scope: Scope,
    options: ListOptions = {},
  ): Promise<StoreResult<Page<MissionPlanRecord>>> {
    let limit: number;
    let cursor: Cursor | null;
    try {
      limit = validLimit(options.limit);
      cursor = decodeCursor(options.cursor);
    } catch {
      return failure({ code: 'validation_failed', path: 'pagination' });
    }

    const filter: Record<string, unknown> = { ...scoped(scope), deletedAt: null };
    if (options.status) {
      filter.status = options.status;
    }
    if (options.titleContains) {
      const escaped = options.titleContains.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.title = { $regex: escaped, $options: 'i' };
    }
    if (cursor) {
      filter.$or = [
        { updatedAt: { $lt: new Date(cursor.updatedAt) } },
        { updatedAt: new Date(cursor.updatedAt), missionPlanId: { $lt: cursor.id } },
      ];
    }

    const plans = await planModel()
      .find(filter)
      .sort({ updatedAt: -1, missionPlanId: -1 })
      .limit(limit + 1)
      .lean();
    const items = plans.slice(0, limit);
    return {
      ok: true,
      value: {
        items: lean(items),
        nextCursor: plans.length > limit ? encodeCursor(items[items.length - 1]) : null,
      },
    };
  }

  async function updateMissionPlan(
    scope: Scope,
    missionPlanId: string,
    version: number,
    patch: MissionPlanPatch,
  ): Promise<StoreResult<MissionPlanRecord>> {
    const current = await planModel()
      .findOne({ ...scoped(scope), missionPlanId, deletedAt: null })
      .lean();
    if (!current) {
      return failure({ code: 'not_found', path: 'missionPlanId' });
    }
    if (current.version !== version) {
      return failure({ code: 'version_conflict', path: 'version' });
    }

    const invalid = validateMission(patch);
    if (invalid) {
      return failure(invalid);
    }

    const changes: Record<string, unknown> = {};
    for (const field of MISSION_FIELDS) {
      if (patch[field] !== undefined && !same(current[field], patch[field])) {
        changes[field] = patch[field];
      }
    }
    if (Object.keys(changes).length === 0) {
      return { ok: true, value: lean(current) };
    }

    const updated = await planModel()
      .findOneAndUpdate(
        { ...scoped(scope), missionPlanId, deletedAt: null, version },
        { $set: changes, $inc: { version: 1 } },
        { new: true, runValidators: true },
      )
      .lean();
    return updated
      ? { ok: true, value: lean(updated) }
      : failure({ code: 'version_conflict', path: 'version' });
  }

  async function deleteMissionPlan(
    scope: Scope,
    missionPlanId: string,
    version: number,
  ): Promise<StoreResult<MissionPlanRecord>> {
    const current = await planModel()
      .findOne({ ...scoped(scope), missionPlanId, deletedAt: null })
      .lean();
    if (!current) {
      return failure({ code: 'not_found', path: 'missionPlanId' });
    }
    if (current.version !== version) {
      return failure({ code: 'version_conflict', path: 'version' });
    }
    const linked = await cardModel().countDocuments({
      ...scoped(scope),
      missionPlanId,
      deletedAt: null,
    });
    if (linked > 0) {
      return failure({ code: 'linked_records', path: 'missionPlanId' });
    }

    const deleted = await planModel()
      .findOneAndUpdate(
        { ...scoped(scope), missionPlanId, deletedAt: null, version },
        { $set: { deletedAt: new Date() }, $inc: { version: 1 } },
        { new: true },
      )
      .lean();
    return deleted
      ? { ok: true, value: lean(deleted) }
      : failure({ code: 'version_conflict', path: 'version' });
  }

  async function createPersonaCards(
    scope: Scope,
    missionPlanId: string | null,
    cards: PersonaCardCreateInput[],
    idempotencyKey?: string,
  ): Promise<StoreResult<PersonaCardRecord[]>> {
    if (!Array.isArray(cards) || cards.length === 0 || cards.length > 8) {
      return failure({ code: 'validation_failed', path: 'cards' });
    }

    const personaIds = new Set<string>();
    for (const card of cards) {
      if (card.personaId === undefined) {
        continue;
      }
      if (typeof card.personaId !== 'string' || !PERSONA_ID_PATTERN.test(card.personaId)) {
        return failure({ code: 'validation_failed', path: 'personaId' });
      }
      if (personaIds.has(card.personaId)) {
        return failure({ code: 'validation_failed', path: 'cards.personaId' });
      }
      personaIds.add(card.personaId);
    }

    if (missionPlanId !== null) {
      const mission = await getMissionPlan(scope, missionPlanId);
      if (!mission.ok) {
        return mission as StoreResult<PersonaCardRecord[]>;
      }
    }

    if (idempotencyKey) {
      const existing = await cardModel()
        .find({ ...scoped(scope), idempotencyKey })
        .sort({ createdAt: 1, personaId: 1 })
        .lean();
      if (existing.length > 0) {
        const original = existing.map((card) =>
          Object.fromEntries(CARD_FIELDS.map((field) => [field, card[field]])),
        );
        const requested = cards.map((card) =>
          Object.fromEntries(CARD_FIELDS.map((field) => [field, card[field]])),
        );
        const matches =
          same(original, requested) &&
          existing.every(
            (card, index) =>
              cards[index].personaId === undefined || card.personaId === cards[index].personaId,
          );
        return matches
          ? { ok: true, value: lean(existing) }
          : failure({ code: 'idempotency_conflict', path: 'idempotencyKey' });
      }
    }

    const handles = cards.map((card) => card.handle);
    if (new Set(handles).size !== handles.length) {
      return failure({ code: 'duplicate_handle', path: 'cards.handle' });
    }
    const duplicates = await cardModel()
      .find({
        ...scoped(scope),
        missionPlanId,
        handle: { $in: handles },
        deletedAt: null,
      })
      .lean();
    if (duplicates.length > 0) {
      return failure({ code: 'duplicate_handle', path: 'cards.handle' });
    }

    for (const card of cards) {
      const error = validateCard(card);
      if (error) {
        return failure(error);
      }
    }

    const docs = cards.map((card) => ({
      ...scoped(scope),
      ...card,
      missionPlanId,
      personaId: card.personaId ?? randomUUID(),
      version: 1,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      deletedAt: null,
    }));
    try {
      const created = await cardModel().insertMany(docs, { ordered: true });
      return { ok: true, value: lean(created) };
    } catch (error) {
      await cardModel()
        .deleteMany({ ...scoped(scope), personaId: { $in: docs.map((doc) => doc.personaId) } })
        .catch((cleanupError) => {
          logger.error('Failed to compensate partial persona batch', cleanupError);
        });
      throw error;
    }
  }

  async function getPersonaCard(
    scope: Scope,
    personaId: string,
  ): Promise<StoreResult<PersonaCardRecord>> {
    const card = await cardModel()
      .findOne({ ...scoped(scope), personaId, deletedAt: null })
      .lean();
    return card
      ? { ok: true, value: lean(card) }
      : failure({ code: 'not_found', path: 'personaId' });
  }

  async function listPersonaCards(
    scope: Scope,
    missionPlanId: string | null | undefined,
    options: { limit?: number; cursor?: string; standalone?: boolean } = {},
  ): Promise<StoreResult<Page<PersonaCardRecord>>> {
    const standalone = options.standalone === true;
    if (standalone && missionPlanId != null) {
      return failure({ code: 'validation_failed', path: 'missionPlanId' });
    }
    if (!standalone) {
      if (missionPlanId == null) {
        return failure({ code: 'validation_failed', path: 'missionPlanId' });
      }
      const mission = await getMissionPlan(scope, missionPlanId);
      if (!mission.ok) {
        return mission as StoreResult<Page<PersonaCardRecord>>;
      }
    }

    let limit: number;
    let cursor: Cursor | null;
    try {
      limit = validLimit(options.limit);
      cursor = decodeCursor(options.cursor);
    } catch {
      return failure({ code: 'validation_failed', path: 'pagination' });
    }

    const filter: Record<string, unknown> = { ...scoped(scope), missionPlanId, deletedAt: null };
    if (cursor) {
      filter.$or = [
        { updatedAt: { $lt: new Date(cursor.updatedAt) } },
        { updatedAt: new Date(cursor.updatedAt), personaId: { $lt: cursor.id } },
      ];
    }
    const cards = await cardModel()
      .find(filter)
      .sort({ updatedAt: -1, personaId: -1 })
      .limit(limit + 1)
      .lean();
    const items = cards.slice(0, limit);
    return {
      ok: true,
      value: {
        items: lean(items),
        nextCursor: cards.length > limit ? encodeCursor(items[items.length - 1]) : null,
      },
    };
  }

  async function updatePersonaCard(
    scope: Scope,
    personaId: string,
    version: number,
    patch: PersonaCardPatch,
  ): Promise<StoreResult<PersonaCardRecord>> {
    const current = await cardModel()
      .findOne({ ...scoped(scope), personaId, deletedAt: null })
      .lean();
    if (!current) {
      return failure({ code: 'not_found', path: 'personaId' });
    }
    if (current.version !== version) {
      return failure({ code: 'version_conflict', path: 'version' });
    }

    const changes: Record<string, unknown> = {};
    for (const field of CARD_FIELDS) {
      if (patch[field] !== undefined && !same(current[field], patch[field])) {
        changes[field] = patch[field];
      }
    }
    if (Object.keys(changes).length === 0) {
      return { ok: true, value: lean(current) };
    }

    if (patch.handle && patch.handle !== current.handle) {
      const duplicate = await cardModel().exists({
        ...scoped(scope),
        missionPlanId: current.missionPlanId,
        handle: patch.handle,
        personaId: { $ne: personaId },
        deletedAt: null,
      });
      if (duplicate) {
        return failure({ code: 'duplicate_handle', path: 'handle' });
      }
    }

    const merged = { ...current, ...changes };
    const error = validateCard(lean<PersonaCardRecord>(merged));
    if (error) {
      return failure(error);
    }

    const updated = await cardModel()
      .findOneAndUpdate(
        { ...scoped(scope), personaId, deletedAt: null, version },
        { $set: changes, $inc: { version: 1 } },
        { new: true, runValidators: true },
      )
      .lean();
    return updated
      ? { ok: true, value: lean(updated) }
      : failure({ code: 'version_conflict', path: 'version' });
  }

  async function deletePersonaCard(
    scope: Scope,
    personaId: string,
    version: number,
  ): Promise<StoreResult<PersonaCardRecord>> {
    const current = await cardModel()
      .findOne({ ...scoped(scope), personaId, deletedAt: null })
      .lean();
    if (!current) {
      return failure({ code: 'not_found', path: 'personaId' });
    }
    if (current.version !== version) {
      return failure({ code: 'version_conflict', path: 'version' });
    }

    const deleted = await cardModel()
      .findOneAndUpdate(
        { ...scoped(scope), personaId, deletedAt: null, version },
        { $set: { deletedAt: new Date() }, $inc: { version: 1 } },
        { new: true },
      )
      .lean();
    return deleted
      ? { ok: true, value: lean(deleted) }
      : failure({ code: 'version_conflict', path: 'version' });
  }

  return {
    createMissionPlan,
    getMissionPlan,
    listMissionPlans,
    updateMissionPlan,
    deleteMissionPlan,
    createPersonaCards,
    getPersonaCard,
    listPersonaCards,
    updatePersonaCard,
    deletePersonaCard,
  };
}
