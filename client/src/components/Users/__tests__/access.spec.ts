import type { TTspiAdminUser, TTspiAdminClinic } from 'librechat-data-provider';
import {
  buildUpdate,
  draftFromUser,
  applyRoleTemplate,
  chatDraftFromUser,
  toggleCapability,
  withMembershipRole,
} from '../access';

const DEFAULTS = {
  doctor: ['propose_knowledge', 'upload_documents', 'view_patients'],
  clinic_staff: ['upload_documents', 'view_patients'],
  clinic_admin: ['manage_staff', 'view_patients'],
};

const CLINICS: TTspiAdminClinic[] = [
  {
    code: 'INERGIS',
    name: 'Inergis Health Clinic',
    status: 'active',
    legacyRef: 'Inergis Health Clinic',
  },
  { code: 'CLINIC-B', name: 'Clinic B', status: 'active', legacyRef: null },
];

function staffUser(overrides: Partial<TTspiAdminUser> = {}): TTspiAdminUser {
  return {
    id: 'u1',
    name: 'Dr A',
    username: 'dra',
    email: 'a@example.com',
    avatar: '',
    provider: 'local',
    chatAdmin: false,
    tspiRole: 'clinic_staff',
    tspiClinicId: 'Inergis Health Clinic',
    emailVerified: true,
    twoFactorEnabled: false,
    suspended: false,
    suspendedAt: null,
    createdAt: null,
    brain: {
      id: 'b1',
      status: 'active',
      platformRoles: ['auditor'],
      memberships: [
        {
          clinicId: 'c1',
          clinicCode: 'INERGIS',
          clinicName: 'Inergis Health Clinic',
          role: 'clinic_staff',
          capabilities: ['upload_documents', 'view_patients'],
          status: 'active',
        },
      ],
      doctor: null,
    },
    ...overrides,
  };
}

describe('applyRoleTemplate', () => {
  it('turns a staff membership into a doctor one and drops template platform roles', () => {
    const { draft, newClinic } = applyRoleTemplate(
      draftFromUser(staffUser()),
      'clinician',
      'Inergis Health Clinic',
      CLINICS,
      DEFAULTS,
    );
    expect(newClinic).toBeNull();
    expect(draft.platformRoles).toEqual([]);
    expect(draft.memberships).toEqual([
      {
        clinicCode: 'INERGIS',
        role: 'doctor',
        capabilities: ['upload_documents', 'view_patients'],
        status: 'active',
      },
    ]);
  });

  it('adds the new clinic and keeps the old membership visible on a clinic move', () => {
    const { draft } = applyRoleTemplate(
      draftFromUser(staffUser()),
      'clinic_staff',
      'CLINIC-B',
      CLINICS,
      DEFAULTS,
    );
    expect(draft.memberships.map((m) => [m.clinicCode, m.status])).toEqual([
      ['INERGIS', 'active'],
      ['CLINIC-B', 'active'],
    ]);
  });

  it('revokes every membership for a role without a clinic', () => {
    const { draft } = applyRoleTemplate(
      draftFromUser(staffUser()),
      'patient',
      null,
      CLINICS,
      DEFAULTS,
    );
    expect(draft.platformRoles).toEqual(['patient']);
    expect(draft.memberships.every((m) => m.status === 'revoked')).toBe(true);
  });

  it('reports a clinic the Brain does not know yet', () => {
    const preview = applyRoleTemplate(
      draftFromUser(staffUser()),
      'clinician',
      'Brand New Clinic',
      CLINICS,
      DEFAULTS,
    );
    expect(preview.newClinic).toBe('Brand New Clinic');
  });
});

describe('capabilities', () => {
  const membership = draftFromUser(staffUser()).memberships[0];

  it('never gives approval to a non-doctor membership', () => {
    expect(toggleCapability(membership, 'approve_treatment_plans', true)).toBe(membership);
  });

  it('resets capabilities to the defaults of a new membership role', () => {
    expect(withMembershipRole(membership, 'clinic_admin', DEFAULTS).capabilities).toEqual([
      'manage_staff',
      'view_patients',
    ]);
  });
});

describe('buildUpdate', () => {
  it('sends nothing when nothing changed', () => {
    const user = staffUser();
    expect(buildUpdate(user, chatDraftFromUser(user), draftFromUser(user), null)).toEqual({});
  });

  it('sends the role change with the full Brain picture the dialog shows', () => {
    const user = staffUser();
    const chat = { ...chatDraftFromUser(user), tspiRole: 'clinician' as const };
    const preview = applyRoleTemplate(
      draftFromUser(user),
      'clinician',
      chat.tspiClinicId,
      CLINICS,
      DEFAULTS,
    );
    const access = {
      ...preview.draft,
      platformRoles: ['auditor'],
      memberships: [
        toggleCapability(preview.draft.memberships[0], 'approve_treatment_plans', true),
      ],
    };
    const update = buildUpdate(user, chat, access, null);
    expect(update.chat).toEqual({ tspiRole: 'clinician', tspiClinicId: 'Inergis Health Clinic' });
    expect(update.brain?.platformRoles).toEqual(['auditor']);
    expect(update.brain?.memberships?.[0].capabilities).toContain('approve_treatment_plans');
  });

  it('leaves memberships to the Brain when it is creating the clinic', () => {
    const user = staffUser();
    const chat = { ...chatDraftFromUser(user), tspiClinicId: 'Brand New Clinic' };
    const update = buildUpdate(user, chat, draftFromUser(user), 'Brand New Clinic');
    expect(update.brain?.memberships).toBeUndefined();
  });

  it('sends only changed Brain fields without a role change', () => {
    const user = staffUser();
    const access = { ...draftFromUser(user), platformRoles: ['auditor', 'platform_admin'] };
    expect(buildUpdate(user, chatDraftFromUser(user), access, null)).toEqual({
      brain: { platformRoles: ['auditor', 'platform_admin'] },
    });
  });
});
