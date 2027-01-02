// file deepcode ignore HardcodedNonCryptoSecret: No hardcoded secrets
import {
  ErrorTypes,
  ViolationTypes,
  ImageEditErrorCode,
  APPROVAL_EXPIRED_ERROR,
  parseLangChainErrorCode,
} from 'librechat-data-provider';
import type { CodeWorkspaceSelectionErrorReason } from 'librechat-data-provider';
import type { ErrorPayload } from './payload';
import { readObject, readString } from './payload';
import { extractJson, isJson } from '../json';

/**
 * The server converts classified LangChain failures into typed payloads, but messages persisted
 * before it did still carry the docs URL, so the code is read back out of the text to localize
 * those the same way. Codes without copy fall through to the provider text, stripped of the URL.
 */
const langChainErrorKeys: Record<string, string> = {
  MODEL_NOT_FOUND: 'com_error_model_not_found',
  MODEL_RATE_LIMIT: 'com_error_model_rate_limit',
};

/** The localization key for a LangChain error code a failure's text names, if it has one. */
export function getLangChainErrorKey(text: string): string | undefined {
  const code = parseLangChainErrorCode(text);
  return code == null ? undefined : langChainErrorKeys[code];
}

let copyKeys: Record<string, string> | undefined;

/**
 * Codes whose whole rendering is one localized sentence. Anything needing a provider name, a
 * number, a permission check or an action has a renderer of its own instead. Built on first use:
 * the codes are read from `librechat-data-provider`, which a module must not read while loading.
 */
function errorCopy(): Record<string, string> {
  copyKeys ??= {
    [ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED]: 'com_error_assistant_output_unsupported',
    [ErrorTypes.TOOL_OUTPUT_UNSUPPORTED]: 'com_error_tool_output_unsupported',
    [ErrorTypes.TOOL_OUTPUT_WITHHELD]: 'com_error_tool_output_withheld',
    [ErrorTypes.ASSISTANT_OUTPUT_WITHHELD]: 'com_error_assistant_output_withheld',
    [ErrorTypes.ASSISTANT_OUTPUT_BLOCKED]: 'com_error_assistant_output_blocked',
    [ErrorTypes.AGENT_ACCESS]: 'com_error_agent_access',
    [ErrorTypes.AGENT_NOT_FOUND]: 'com_error_agent_not_found',
    [ErrorTypes.ENDPOINT_ADDRESS_BLOCKED]: 'com_error_endpoint_address_blocked',
    [ErrorTypes.CODE_ENVIRONMENT_REFUSED]: 'com_error_code_environment_refused',
    [ErrorTypes.CODE_FILES_REFUSED]: 'com_error_code_files_refused',
    [ErrorTypes.CODE_FILES_RATE_LIMITED]: 'com_error_code_files_rate_limited',
    [ErrorTypes.PAUSE_SAVE_FAILED]: 'com_error_pause_save_failed',
    [ErrorTypes.RUN_PROCESS_LOST]: 'com_error_run_process_lost',
    [ErrorTypes.MODERATION]: 'com_error_moderation',
    [ErrorTypes.INVALID_ACTION]: 'com_error_invalid_action_error',
    [ErrorTypes.MODELS_NOT_LOADED]: 'com_error_models_not_loaded',
    [ErrorTypes.GOOGLE_TOOL_CONFLICT]: 'com_error_google_tool_conflict',
    [ErrorTypes.GOOGLE_VIDEO_UNPROCESSABLE]: 'com_error_google_video_unprocessable',
    [ErrorTypes.RESOURCE_RECOVERY_REQUIRED]: 'com_error_resource_recovery_required',
    [ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED]:
      'com_error_stateful_code_environment_not_allowed',
    [ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE]:
      'com_error_code_interpreter_spreadsheet_unavailable',
    [ErrorTypes.STREAM_EXPIRED]: 'com_error_stream_expired',
    [ErrorTypes.SUBSCRIPTION_RUN_REFUSED]: 'com_error_subscription_run_refused',
    [ErrorTypes.FILE_UNAVAILABLE]: 'com_error_file_unavailable',
    [ErrorTypes.MODEL_STREAM_CLOSED]: 'com_error_model_stream_closed',
    [ErrorTypes.MODEL_STREAM_STALLED]: 'com_error_model_stream_stalled',
    [ErrorTypes.COMPACTION_FAILED]: 'com_error_compaction_failed',
    [ErrorTypes.DOCUMENT_PAGE_LIMIT]: 'com_error_document_page_limit',
    [ErrorTypes.SESSION_RUN_BUDGET_EXHAUSTED]: 'com_error_session_run_budget_exhausted',
    [ErrorTypes.SESSION_RUN_BUDGET_UNAVAILABLE]: 'com_error_session_run_budget_unavailable',
    [ErrorTypes.OUTPUT_BUDGET_EXHAUSTED]: 'com_error_output_budget_exhausted',
    [ErrorTypes.TOOL_CALL_TRUNCATED]: 'com_error_tool_call_truncated',
    [ErrorTypes.MODEL_TOOL_CALL_FAILED]: 'com_error_model_tool_call_failed',
    [ErrorTypes.MODEL_NO_ANSWER]: 'com_error_model_no_answer',
    [ErrorTypes.SDK_RUNTIME_INVALID]: 'com_error_sdk_runtime_invalid',
    [ErrorTypes.SDK_RUNTIME_FORBIDDEN]: 'com_error_sdk_runtime_forbidden',
    [ErrorTypes.SDK_RUNTIME_UNAVAILABLE]: 'com_error_sdk_runtime_unavailable',
    [ErrorTypes.SDK_RUNTIME_TOOLS_UNSUPPORTED]: 'com_error_sdk_runtime_tools_unsupported',
    [ErrorTypes.SDK_RUNTIME_COMPOSITION_UNSUPPORTED]:
      'com_error_sdk_runtime_composition_unsupported',
    [ErrorTypes.A2A_ANSWER_REVISED]: 'com_error_a2a_answer_revised',
    [ErrorTypes.A2A_FILES_UNSUPPORTED]: 'com_error_a2a_files_unsupported',
    [ErrorTypes.A2A_HISTORY_UNSUPPORTED]: 'com_error_a2a_history_unsupported',
    [ErrorTypes.A2A_QUESTION_UNSUPPORTED]: 'com_error_a2a_question_unsupported',
    [ErrorTypes.A2A_REJECTED]: 'com_error_a2a_rejected',
    [ErrorTypes.A2A_TASK_FAILED]: 'com_error_a2a_task_failed',
    [ErrorTypes.A2A_TOO_LARGE]: 'com_error_a2a_too_large',
    [ErrorTypes.A2A_UNAVAILABLE]: 'com_error_a2a_unavailable',
    [ErrorTypes.AUTH_FAILED]: 'com_error_auth_failed',
    [ErrorTypes.AUTH_RATE_LIMITED]: 'com_error_auth_rate_limited',
    [ErrorTypes.AUTH_BANNED]: 'com_error_auth_banned',
    [ErrorTypes.AUTH_CROSS_ORIGIN]: 'com_auth_error_login_cross_origin',
    [ViolationTypes.BAN]: 'com_error_ban',
    [ViolationTypes.CONVO_ACCESS]: 'com_error_convo_access',
    [ViolationTypes.TOOL_CALL_LIMIT]: 'com_error_tool_call_limit',
    [ViolationTypes.SHARE_LIMIT]: 'com_error_share_limit',
    [ViolationTypes.LOGINS]: 'com_error_logins',
    [ViolationTypes.REGISTRATIONS]: 'com_error_registrations',
    [ViolationTypes.RESET_PASSWORD_LIMIT]: 'com_error_reset_password_limit',
    [ViolationTypes.VERIFY_EMAIL_LIMIT]: 'com_error_verify_email_limit',
    [ViolationTypes.NON_BROWSER]: 'com_error_non_browser',
    [ViolationTypes.GENERAL]: 'com_error_request_blocked',
    [ImageEditErrorCode.invalid]: 'com_error_image_edit_invalid',
    [ImageEditErrorCode.sourceNotFound]: 'com_error_image_edit_source_not_found',
    [ImageEditErrorCode.unsupportedImage]: 'com_error_image_edit_unsupported_image',
    [ImageEditErrorCode.imageTooLarge]: 'com_error_image_edit_image_too_large',
    [ImageEditErrorCode.checkFailed]: 'com_error_image_edit_check_failed',
    [ImageEditErrorCode.notQueueable]: 'com_error_image_edit_not_queueable',
    [ImageEditErrorCode.notSupported]: 'com_error_image_edit_not_supported',
  };
  return copyKeys;
}

/** The one localized sentence an error code renders as, when that is its whole rendering. */
export function errorCopyKey(code: string): string | undefined {
  const copy = errorCopy();
  return Object.prototype.hasOwnProperty.call(copy, code) ? copy[code] : undefined;
}

/** Why a code workspace selection was refused, as the sentence a reader is shown. */
export const codeWorkspaceErrorKeys: Record<CodeWorkspaceSelectionErrorReason, string> = {
  required: 'com_error_code_workspace_required',
  invalid: 'com_error_code_workspace_invalid',
  worker_unavailable: 'com_error_code_workspace_worker_unavailable',
  unsupported: 'com_error_code_workspace_unsupported',
  missing: 'com_error_code_workspace_missing',
  locked: 'com_error_code_workspace_locked',
};

/** What a failed turn's persisted text turned out to be. */
export type ErrorTextClass =
  /** A LangChain failure an older server persisted as prose; `key` localizes it. */
  | { kind: 'langchain'; key: string }
  /** A sentence of this app's own that is stored as prose; `key` localizes it. */
  | { kind: 'sentence'; key: string }
  /** Prose with no JSON payload in it. */
  | { kind: 'prose' }
  /**
   * A JSON payload. `payload` is what a renderer reads: the body itself, or its OpenAI-style
   * `error` envelope when only the envelope names a code. `code` is that code, if any.
   */
  | { kind: 'payload'; json: ErrorPayload; payload: ErrorPayload; code?: string };

/**
 * Reads a failed turn's text. Three kinds of text arrive: a typed payload this app produced, a
 * provider's own error body, and unclassified prose.
 */
export function classifyErrorText(text: string): ErrorTextClass {
  if (text === APPROVAL_EXPIRED_ERROR) {
    return { kind: 'sentence', key: 'com_error_approval_expired' };
  }

  const langChainKey = getLangChainErrorKey(text);
  if (langChainKey != null) {
    return { kind: 'langchain', key: langChainKey };
  }

  const jsonString = extractJson(text);
  if (!isJson(jsonString)) {
    return { kind: 'prose' };
  }

  const json = JSON.parse(jsonString) as ErrorPayload;
  /** A start that failed on the server answers `{ error }` with the text a failed run would keep. */
  const inner = readString(json, 'error');
  if (inner?.startsWith('{') && isJson(inner)) {
    return classifyErrorText(inner);
  }
  /**
   * OpenAI-compatible bodies nest their `code` and `type` under `error`. When the top level names
   * neither, that envelope is the payload a renderer reads; a top-level `type`, even a generic one
   * like Anthropic's `"error"`, keeps the body as it is.
   */
  const envelope = readObject(json, 'error');
  const topLevelKey = readString(json, 'code') ?? readString(json, 'type');
  const nestedKey =
    topLevelKey == null
      ? (readString(envelope, 'code') ?? readString(envelope, 'type'))
      : undefined;
  const payload = nestedKey != null && envelope != null ? envelope : json;
  /** A content-filter block names itself under `error`, where a provider body keeps its prose. */
  const blocked =
    readString(json, 'error') === ErrorTypes.CONTENT_FILTER_BLOCK
      ? ErrorTypes.CONTENT_FILTER_BLOCK
      : undefined;
  /** A start refused over sign-ins keeps the `code` its API callers know; `type` says why. */
  const refused =
    readString(json, 'type') === ErrorTypes.MCP_SIGN_IN_REFUSED
      ? ErrorTypes.MCP_SIGN_IN_REFUSED
      : undefined;
  return { kind: 'payload', json, payload, code: refused ?? topLevelKey ?? nestedKey ?? blocked };
}
