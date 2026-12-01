import type { TTspiRole } from '../config';

/** TSPI Brain account and membership status. */
export type TTspiBrainStatus = 'active' | 'suspended' | 'revoked';
export type TTspiClinicRole = 'clinic_admin' | 'doctor' | 'clinic_staff';

export type TTspiBrainMembership = {
  clinicId: string;
  clinicCode: string;
  clinicName: string;
  role: TTspiClinicRole;
  capabilities: string[];
  status: TTspiBrainStatus;
};

export type TTspiBrainDoctor = {
  licenseNumber: string | null;
  licenseAuthority: string | null;
  licenseCountry: string | null;
  licenseVerified: boolean;
  licenseVerifiedAt: string | null;
};

/** The Brain's record of a chat user: what they may do in TSPI. */
export type TTspiBrainUser = {
  id: string;
  status: TTspiBrainStatus;
  platformRoles: string[];
  memberships: TTspiBrainMembership[];
  doctor: TTspiBrainDoctor | null;
};

/** One row of the admin Users page: the chat account and its Brain record. */
export type TTspiAdminUser = {
  id: string;
  name: string;
  username: string;
  email: string;
  avatar: string;
  provider: string;
  /** The chat's own admin role (LibreChat ADMIN / USER). */
  chatAdmin: boolean;
  tspiRole: TTspiRole | null;
  tspiClinicId: string | null;
  emailVerified: boolean;
  twoFactorEnabled: boolean;
  suspended: boolean;
  suspendedAt: string | null;
  createdAt: string | null;
  /** null: not in the Brain yet (no TSPI role ever set), or the Brain is not connected. */
  brain: TTspiBrainUser | null;
};

export type TTspiAdminClinic = {
  code: string;
  name: string;
  status: string;
  legacyRef: string | null;
};

export type TTspiAdminVocabulary = {
  platformRoles: string[];
  clinicRoles: TTspiClinicRole[];
  capabilities: string[];
  defaultCapabilities: Record<TTspiClinicRole, string[]>;
};

export type TTspiAdminUsersResponse = {
  users: TTspiAdminUser[];
  clinics: TTspiAdminClinic[];
  vocabulary: TTspiAdminVocabulary | null;
  brain: { connected: boolean; error: string | null };
};

export type TTspiAdminMembershipInput = {
  clinicCode: string;
  role: TTspiClinicRole;
  capabilities: string[];
  status: TTspiBrainStatus;
};

/** Chat fields and Brain access in one save. A changed `tspiRole` or `tspiClinicId` first
 * resets the Brain's access from the role's template; `brain` is then applied on top, so it is
 * the final state. */
export type TTspiAdminUserUpdate = {
  chat?: {
    name?: string;
    chatAdmin?: boolean;
    tspiRole?: TTspiRole | null;
    tspiClinicId?: string | null;
  };
  brain?: {
    platformRoles?: string[];
    memberships?: TTspiAdminMembershipInput[];
    licenseVerified?: boolean;
  };
};

export type TTspiAdminUserMutation = {
  user: TTspiAdminUser;
  /** Set when the chat change saved but the Brain call failed. */
  brainError: string | null;
};
