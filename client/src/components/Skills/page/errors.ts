import {
  SKILL_NAME_CONFLICT,
  SKILL_NAME_MAX_LENGTH,
  SKILL_SUGGESTION_STALE,
  SKILL_BODY_MAX_LENGTH,
  SKILL_DESCRIPTION_MAX_LENGTH,
} from 'librechat-data-provider';
import type { SkillValues } from './values';
import type { useLocalize } from '~/hooks';
import { getBodyParserErrorKey } from '~/utils/errors';

type Localize = ReturnType<typeof useLocalize>;

interface Issue {
  field: string;
  code: string;
}

interface ErrorBody {
  error?: string;
  message?: string;
  issues?: Issue[];
}

export interface SkillError {
  /** The stored skill changed under the edit, so the page should load the new version. */
  conflict: boolean;
  /** Problems the server found in a field, each to be shown on that field's label line. */
  fields: Array<[keyof SkillValues, string]>;
  /** What to say when no field is to blame. */
  message: string;
}

/** What a failed save means for the page: a stale version, a field the server rejected, or
 *  nothing more specific than that it did not work. */
export function skillError(error: unknown, creating: boolean, localize: Localize): SkillError {
  const bodyErrorKey = getBodyParserErrorKey(error);
  if (bodyErrorKey) {
    return {
      conflict: false,
      fields: [],
      message: localize(bodyErrorKey),
    };
  }
  const response = (error as { response?: { status?: number; data?: ErrorBody } })?.response;
  const data = response?.data;
  const fallback = localize(creating ? 'com_ui_skill_create_error' : 'com_ui_skill_update_error');
  const result: SkillError = {
    conflict: false,
    fields: [],
    message: data?.message || fallback,
  };
  if (response?.status === 409) {
    if (creating) {
      result.fields.push(['name', localize('com_ui_skill_name_exists')]);
    } else {
      result.conflict = true;
    }
    return result;
  }
  for (const { field, code } of data?.issues ?? []) {
    const message = issueMessage(field, code, localize);
    if (message != null && (field === 'name' || field === 'description' || field === 'body')) {
      result.fields.push([field, message]);
    }
  }
  if (result.fields.length === 0 && data?.issues?.length) {
    result.message = localize('com_ui_skill_validation_error');
  }
  return result;
}

/** What to tell someone whose restore failed: the skill moved on since the page loaded, another
 *  skill took the name the version had, or nothing more specific than that it did not work. */
export function restoreError(error: unknown, localize: Localize): string {
  const response = (error as { response?: { status?: number; data?: { code?: string } } })
    ?.response;
  if (response?.status === 409) {
    const taken = response.data?.code === SKILL_NAME_CONFLICT;
    return localize(taken ? 'com_ui_skill_revision_name_taken' : 'com_ui_skill_revision_stale');
  }
  return localize('com_ui_skill_revision_restore_error');
}

/** What to tell someone whose approval failed: the skill moved on and the suggestion went with
 *  it, another skill took the name, or nothing more specific than that it did not work. */
export function suggestionError(error: unknown, localize: Localize): string {
  const response = (error as { response?: { status?: number; data?: { code?: string } } })
    ?.response;
  if (response?.status === 409) {
    const code = response.data?.code;
    if (code === SKILL_SUGGESTION_STALE) {
      return localize('com_ui_skill_suggestion_stale');
    }
    if (code === SKILL_NAME_CONFLICT) {
      return localize('com_ui_skill_revision_name_taken');
    }
  }
  return localize('com_ui_skill_suggestion_approve_error');
}

function issueMessage(field: string, code: string, localize: Localize): string | null {
  if (field === 'name') {
    if (code === 'REQUIRED') {
      return localize('com_ui_skill_name_required');
    }
    if (code === 'TOO_LONG') {
      return localize('com_ui_skill_name_too_long', { 0: String(SKILL_NAME_MAX_LENGTH) });
    }
    if (code === 'INVALID_FORMAT') {
      return localize('com_ui_skill_name_invalid');
    }
    if (code === 'RESERVED_PREFIX' || code === 'RESERVED_WORD') {
      return localize('com_ui_skill_name_reserved');
    }
  }
  if (field === 'description') {
    if (code === 'REQUIRED') {
      return localize('com_ui_skill_description_required');
    }
    if (code === 'TOO_LONG') {
      return localize('com_ui_skill_description_too_long', {
        0: String(SKILL_DESCRIPTION_MAX_LENGTH),
      });
    }
  }
  if (field === 'body' && code === 'TOO_LONG') {
    return localize('com_ui_skill_instructions_too_long', { 0: String(SKILL_BODY_MAX_LENGTH) });
  }
  return localize('com_ui_skill_validation_error');
}
