export type PlanStatus = 'draft' | 'approved' | 'archived';
export type VerificationStatus = 'corroborated' | 'mixed' | 'uncorroborated';

export type Scope = {
  tenantId: string;
  ownerId: string;
};

export type Verification = {
  status: VerificationStatus;
  evidence: Array<{ claim: string; sources: string[] }>;
  assumptions: string[];
};

export type MissionPlanRecord = {
  missionPlanId: string;
  tenantId: string;
  ownerId: string;
  title: string;
  endGoal: string;
  contentMarkdown: string;
  status: PlanStatus;
  version: number;
  idempotencyKey?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type PersonaCardRecord = {
  personaId: string;
  missionPlanId: string | null;
  tenantId: string;
  ownerId: string;
  handle: string;
  name: string;
  age: number;
  occupation: string;
  location: string;
  interests: string[];
  avoids: string[];
  engagement_archetype: string;
  active_hours: string;
  vibe: string;
  details: string | null;
  verification: Verification;
  version: number;
  idempotencyKey?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type MissionPlanInput = Pick<MissionPlanRecord, 'title' | 'endGoal' | 'contentMarkdown'> & {
  status?: PlanStatus;
  idempotencyKey?: string;
};

export type MissionPlanPatch = Partial<
  Pick<MissionPlanRecord, 'title' | 'endGoal' | 'contentMarkdown' | 'status'>
>;

export type PersonaCardInput = Omit<
  PersonaCardRecord,
  | 'personaId'
  | 'missionPlanId'
  | 'tenantId'
  | 'ownerId'
  | 'version'
  | 'createdAt'
  | 'updatedAt'
  | 'deletedAt'
>;

export type PersonaCardCreateInput = PersonaCardInput & {
  personaId?: string;
};

export type PersonaCardPatch = Partial<Omit<PersonaCardInput, 'missionPlanId'>>;

export type Page<T> = {
  items: T[];
  nextCursor: string | null;
};

export type StoreErrorCode =
  | 'not_found'
  | 'version_conflict'
  | 'validation_failed'
  | 'duplicate_handle'
  | 'missing_evidence'
  | 'linked_records'
  | 'idempotency_conflict';

export type StoreResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: {
        code: StoreErrorCode;
        path?: string;
        first?: number;
        duplicate?: number;
      };
    };
