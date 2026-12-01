import type { TranslationKeys } from '~/hooks';

/** Brain vocabulary -> labels. A value the Brain adds later shows as itself until it gets one. */
const LABELS: Record<string, TranslationKeys> = {
  platform_admin: 'com_tspi_users_role_platform_admin',
  auditor: 'com_tspi_users_role_auditor',
  knowledge_reviewer: 'com_tspi_users_role_knowledge_reviewer',
  patient: 'com_tspi_users_role_patient',
  clinic_admin: 'com_tspi_users_role_clinic_admin',
  doctor: 'com_tspi_users_role_doctor',
  clinic_staff: 'com_tspi_users_role_clinic_staff',
  clinician: 'com_tspi_users_role_clinician',
  reviewer: 'com_tspi_users_role_reviewer',
  view_patients: 'com_tspi_users_cap_view_patients',
  register_patients: 'com_tspi_users_cap_register_patients',
  edit_patient_records: 'com_tspi_users_cap_edit_patient_records',
  upload_documents: 'com_tspi_users_cap_upload_documents',
  approve_treatment_plans: 'com_tspi_users_cap_approve_treatment_plans',
  manage_staff: 'com_tspi_users_cap_manage_staff',
  propose_knowledge: 'com_tspi_users_cap_propose_knowledge',
  active: 'com_tspi_users_status_active',
  suspended: 'com_tspi_users_status_suspended',
  revoked: 'com_tspi_users_status_revoked',
};

export function vocabLabel(localize: (key: TranslationKeys) => string, value: string): string {
  const key = LABELS[value];
  return key ? localize(key) : value;
}

export const TSPI_ROLE_OPTIONS = [
  'patient',
  'clinic_staff',
  'clinician',
  'reviewer',
  'auditor',
] as const;
