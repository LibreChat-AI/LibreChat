import type { TSkillImportFailedFile, TSkillImportFailedResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

export type ImportFailure = {
  /** `skill_import_rollback_failed` also means the leftover skill needs deleting. */
  code: TSkillImportFailedResponse['error'];
  files: TSkillImportFailedFile[];
};

/**
 * An import that could not persist every bundled file is rolled back whole and
 * answered with `failedFiles`. Those paths are the only place the user learns
 * which resources their archive lost, so they are rendered in the dialog
 * instead of being flattened into a toast that disappears.
 */
export function getImportFailure(error: unknown): ImportFailure | null {
  const data = (error as { response?: { data?: unknown } })?.response?.data;
  if (data == null || typeof data !== 'object') {
    return null;
  }
  const body = data as Partial<TSkillImportFailedResponse>;
  if (
    (body.error !== 'skill_import_incomplete' &&
      body.error !== 'skill_import_rollback_failed' &&
      body.error !== 'skill_import_cleanup_incomplete') ||
    !Array.isArray(body.failedFiles)
  ) {
    return null;
  }
  return { code: body.error, files: body.failedFiles };
}

export function failureMessageKey(code: ImportFailure['code']): TranslationKeys {
  if (code === 'skill_import_rollback_failed') {
    return 'com_ui_skill_upload_rollback_failed';
  }
  if (code === 'skill_import_cleanup_incomplete') {
    return 'com_ui_skill_upload_cleanup_incomplete';
  }
  return 'com_ui_skill_upload_incomplete';
}
