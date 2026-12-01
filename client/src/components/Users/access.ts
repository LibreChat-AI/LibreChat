import type {
  TTspiRole,
  TTspiAdminUser,
  TTspiClinicRole,
  TTspiAdminClinic,
  TTspiAdminUserUpdate,
  TTspiAdminMembershipInput,
} from 'librechat-data-provider';

/** What the Users dialog edits on the Brain side. */
export type AccessDraft = {
  platformRoles: string[];
  memberships: TTspiAdminMembershipInput[];
  licenseVerified: boolean;
};

/** The chat role's template in the Brain. Keep in step with CHAT_ROLE_MAP in the Brain
 * (apps/ai-engine/app/api/v2/identity.py). The preview only has to be close: the dialog sends its
 * final state, and the Brain applies that last. */
export const CHAT_ROLE_TEMPLATES: Record<
  TTspiRole,
  { membership: TTspiClinicRole | null; platform: string[] }
> = {
  clinician: { membership: 'doctor', platform: [] },
  clinic_staff: { membership: 'clinic_staff', platform: [] },
  reviewer: { membership: 'doctor', platform: ['knowledge_reviewer'] },
  auditor: { membership: null, platform: ['auditor'] },
  patient: { membership: null, platform: ['patient'] },
};

/** Platform roles the chat role decides; a role change removes them before adding its own. */
const TEMPLATE_PLATFORM_ROLES = new Set(['knowledge_reviewer', 'auditor', 'patient']);
const APPROVE = 'approve_treatment_plans';

export function draftFromUser(user: TTspiAdminUser): AccessDraft {
  return {
    platformRoles: [...(user.brain?.platformRoles ?? [])].sort(),
    memberships: (user.brain?.memberships ?? []).map((m) => ({
      clinicCode: m.clinicCode,
      role: m.role,
      capabilities: [...m.capabilities].sort(),
      status: m.status,
    })),
    licenseVerified: user.brain?.doctor?.licenseVerified === true,
  };
}

/** The Brain's lookup for a chat clinic value: its legacy name first, then its code. */
export function findClinic(
  clinics: TTspiAdminClinic[],
  value: string | null,
): TTspiAdminClinic | undefined {
  const wanted = value?.trim();
  if (!wanted) {
    return undefined;
  }
  return (
    clinics.find((c) => c.legacyRef === wanted) ??
    clinics.find((c) => c.code === wanted.toUpperCase())
  );
}

export type TemplatePreview = {
  draft: AccessDraft;
  /** A clinic value the Brain does not know yet: it creates the clinic on save. */
  newClinic: string | null;
};

/** What a change of TSPI role or clinic does to the Brain record, from the saved state. */
export function applyRoleTemplate(
  saved: AccessDraft,
  tspiRole: TTspiRole | null,
  clinicValue: string | null,
  clinics: TTspiAdminClinic[],
  defaultCapabilities: Record<TTspiClinicRole, string[]>,
): TemplatePreview {
  const template = tspiRole ? CHAT_ROLE_TEMPLATES[tspiRole] : null;
  const platformRoles = [
    ...new Set([
      ...saved.platformRoles.filter((role) => !TEMPLATE_PLATFORM_ROLES.has(role)),
      ...(template?.platform ?? []),
    ]),
  ].sort();

  const membershipRole = template?.membership ?? null;
  if (!membershipRole) {
    return {
      draft: {
        ...saved,
        platformRoles,
        memberships: saved.memberships.map((m) => ({ ...m, status: 'revoked' })),
      },
      newClinic: null,
    };
  }

  const clinic = findClinic(clinics, clinicValue);
  if (!clinic) {
    const pending = clinicValue?.trim() || null;
    return { draft: { ...saved, platformRoles }, newClinic: pending };
  }

  const existing = saved.memberships.find((m) => m.clinicCode === clinic.code);
  const memberships = existing
    ? saved.memberships.map((m) =>
        m.clinicCode === clinic.code
          ? { ...m, role: membershipRole, status: 'active' as const }
          : m,
      )
    : [
        ...saved.memberships,
        {
          clinicCode: clinic.code,
          role: membershipRole,
          capabilities: [...(defaultCapabilities[membershipRole] ?? [])].sort(),
          status: 'active' as const,
        },
      ];
  return { draft: { ...saved, platformRoles, memberships }, newClinic: null };
}

/** Approving plans belongs to doctors only (the Brain refuses it elsewhere). */
export function withMembershipRole(
  membership: TTspiAdminMembershipInput,
  role: TTspiClinicRole,
  defaultCapabilities: Record<TTspiClinicRole, string[]>,
): TTspiAdminMembershipInput {
  return { ...membership, role, capabilities: [...(defaultCapabilities[role] ?? [])].sort() };
}

export function toggleCapability(
  membership: TTspiAdminMembershipInput,
  capability: string,
  on: boolean,
): TTspiAdminMembershipInput {
  if (on && capability === APPROVE && membership.role !== 'doctor') {
    return membership;
  }
  const set = new Set(membership.capabilities);
  if (on) {
    set.add(capability);
  } else {
    set.delete(capability);
  }
  return { ...membership, capabilities: [...set].sort() };
}

export const isDoctorDraft = (draft: AccessDraft) =>
  draft.memberships.some((m) => m.role === 'doctor' && m.status !== 'revoked');

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

const sameMemberships = (a: TTspiAdminMembershipInput[], b: TTspiAdminMembershipInput[]) =>
  a.length === b.length &&
  a.every((m) => {
    const other = b.find((o) => o.clinicCode === m.clinicCode);
    return (
      other != null &&
      other.role === m.role &&
      other.status === m.status &&
      sameList(other.capabilities, m.capabilities)
    );
  });

export type ChatDraft = {
  name: string;
  chatAdmin: boolean;
  tspiRole: TTspiRole | null;
  tspiClinicId: string | null;
};

export const chatDraftFromUser = (user: TTspiAdminUser): ChatDraft => ({
  name: user.name,
  chatAdmin: user.chatAdmin,
  tspiRole: user.tspiRole,
  tspiClinicId: user.tspiClinicId,
});

export const roleOrClinicChanged = (user: TTspiAdminUser, chat: ChatDraft) =>
  chat.tspiRole !== user.tspiRole ||
  (chat.tspiClinicId?.trim() || null) !== (user.tspiClinicId?.trim() || null);

/** Only what changed. After a role or clinic change the whole Brain picture is sent, because the
 * Brain resets it from the template first and must end where the dialog showed. */
export function buildUpdate(
  user: TTspiAdminUser,
  chat: ChatDraft,
  access: AccessDraft | null,
  newClinic: string | null,
): TTspiAdminUserUpdate {
  const update: TTspiAdminUserUpdate = {};
  const chatUpdate: NonNullable<TTspiAdminUserUpdate['chat']> = {};
  const name = chat.name.trim();
  if (name && name !== user.name) {
    chatUpdate.name = name;
  }
  if (chat.chatAdmin !== user.chatAdmin) {
    chatUpdate.chatAdmin = chat.chatAdmin;
  }
  const roleChanged = roleOrClinicChanged(user, chat);
  if (roleChanged) {
    chatUpdate.tspiRole = chat.tspiRole;
    chatUpdate.tspiClinicId = chat.tspiClinicId?.trim() || null;
  }
  if (Object.keys(chatUpdate).length > 0) {
    update.chat = chatUpdate;
  }
  if (!access) {
    return update;
  }

  const saved = draftFromUser(user);
  const brain: NonNullable<TTspiAdminUserUpdate['brain']> = {};
  if (roleChanged || !sameList(access.platformRoles, saved.platformRoles)) {
    brain.platformRoles = access.platformRoles;
  }
  /** A clinic the Brain creates on save has no code yet, so the template's membership stands. */
  if (!newClinic && (roleChanged || !sameMemberships(access.memberships, saved.memberships))) {
    brain.memberships = access.memberships;
  }
  if (access.licenseVerified !== saved.licenseVerified) {
    brain.licenseVerified = access.licenseVerified;
  }
  if (Object.keys(brain).length > 0) {
    update.brain = brain;
  }
  return update;
}
