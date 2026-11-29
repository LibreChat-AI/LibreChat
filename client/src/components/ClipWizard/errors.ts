import { CLIP_WIZARD_ERROR_CODES } from 'librechat-data-provider';
import type {
  TClipWizardErrorCode,
  TClipWizardIssue,
  TClipWizardScriptLimits,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

const CODES: ReadonlySet<string> = new Set(CLIP_WIZARD_ERROR_CODES);

type ErrorBody = { error?: { code?: unknown }; issues?: unknown; script?: unknown };

const bodyOf = (error: unknown): ErrorBody | undefined =>
  (error as { response?: { data?: ErrorBody } } | null)?.response?.data;

/** The stable code a wizard endpoint answered with; `server_error` for anything else. */
export function clipWizardErrorCode(error: unknown): TClipWizardErrorCode {
  const code = bodyOf(error)?.error?.code;
  return typeof code === 'string' && CODES.has(code)
    ? (code as TClipWizardErrorCode)
    : 'server_error';
}

/** Field issues of an `invalid_storyboard` answer. */
export function clipWizardErrorIssues(error: unknown): TClipWizardIssue[] {
  const issues = bodyOf(error)?.issues;
  return Array.isArray(issues)
    ? issues.filter(
        (item): item is TClipWizardIssue =>
          typeof item?.field === 'string' && typeof item?.message === 'string',
      )
    : [];
}

export const ERROR_TEXT: Record<TClipWizardErrorCode, TranslationKeys> = {
  wizard_disabled: 'com_clipwizard_error_disabled',
  not_allowed: 'com_clipwizard_error_not_allowed',
  insufficient_credit: 'com_clipwizard_error_credit',
  provider_failed: 'com_clipwizard_error_provider',
  no_sample: 'com_clipwizard_error_no_sample',
  invalid_request: 'com_clipwizard_error_invalid',
  invalid_storyboard: 'com_clipwizard_error_storyboard',
  busy: 'com_clipwizard_error_busy',
  unavailable: 'com_clipwizard_error_unavailable',
  cap_exceeded: 'com_clipwizard_error_cap',
  model_unavailable: 'com_clipwizard_error_model',
  script_too_long: 'com_clipwizard_error_script_too_long',
  topic_too_long: 'com_clipwizard_error_topic_too_long',
  invalid_image: 'com_clipwizard_error_image',
  invalid_audio: 'com_clipwizard_error_audio',
  not_found: 'com_clipwizard_error_not_found',
  project_limit: 'com_clipwizard_error_project_limit',
  version_conflict: 'com_clipwizard_error_version_conflict',
  server_error: 'com_clipwizard_error_server',
};

/** What an over-long script came to, from a `script_too_long` answer; null when it carries none. */
export function clipWizardScriptLimits(error: unknown): TClipWizardScriptLimits | null {
  const script = bodyOf(error)?.script as Partial<TClipWizardScriptLimits> | undefined;
  return typeof script?.estimatedSec === 'number' &&
    typeof script.maxDurationSec === 'number' &&
    typeof script.parts === 'number'
    ? {
        estimatedSec: script.estimatedSec,
        maxDurationSec: script.maxDurationSec,
        parts: script.parts,
      }
    : null;
}
