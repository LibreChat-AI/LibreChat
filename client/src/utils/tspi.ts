import type { UIActionResult } from '@mcp-ui/client';
import { getResponseStatus } from './errors';

const REPORT_ID = '([A-Za-z0-9_-]{8,64})';
const PROMPT_PATTERN = new RegExp(
  `\\bPDF\\b[^\\n]*?\\breport(?:\\s+id)?[\\s:#]+\`?${REPORT_ID}`,
  'i',
);
const ID_PATTERN = new RegExp(`^${REPORT_ID}$`);

const readReportId = (params: Record<string, unknown> | undefined): string | undefined => {
  const id = params?.report_id ?? params?.reportId;
  return typeof id === 'string' && ID_PATTERN.test(id) ? id : undefined;
};

/**
 * Recognizes the TSPI "Download PDF" button, whichever action shape the panel sends, so the
 * PDF is fetched straight from the server instead of being handed to the model.
 */
export function getTspiPdfReportId(result: UIActionResult): string | undefined {
  if (result.type === 'prompt') {
    return PROMPT_PATTERN.exec(result.payload.prompt ?? '')?.[1];
  }
  if (result.type === 'intent' && /pdf/i.test(result.payload.intent ?? '')) {
    return readReportId(result.payload.params);
  }
  if (result.type === 'tool' && /pdf/i.test(result.payload.toolName ?? '')) {
    return readReportId(result.payload.params);
  }
  return undefined;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/i;

export interface TspiConfirmationAction {
  confirmationId: string;
  decision: 'confirm' | 'cancel';
  payloadSha256: string;
}

export interface TspiOpenPatientAction {
  patientId: string;
  patientNumber?: string;
}

const intentParams = (
  result: UIActionResult,
  intent: string,
): Record<string, unknown> | undefined =>
  result.type === 'intent' && result.payload.intent === intent ? result.payload.params : undefined;

/**
 * Recognizes the TSPI Confirm / Cancel buttons on a pending change (M04). The click goes to
 * TspiChat's own route and on to the TSPI Brain, never to the model, so the model cannot confirm.
 */
export function getTspiConfirmation(result: UIActionResult): TspiConfirmationAction | undefined {
  const params = intentParams(result, 'tspi.confirmation');
  const id = params?.confirmation_id;
  const sha = params?.payload_sha256;
  const decision = params?.decision;
  if (typeof id !== 'string' || !SAFE_ID.test(id) || typeof sha !== 'string' || !SHA256.test(sha)) {
    return undefined;
  }
  if (decision !== 'confirm' && decision !== 'cancel') {
    return undefined;
  }
  return { confirmationId: id, decision, payloadSha256: sha };
}

/** Recognizes the TSPI Open button on a patient (M04). */
export function getTspiOpenPatient(result: UIActionResult): TspiOpenPatientAction | undefined {
  const params = intentParams(result, 'tspi.open_patient');
  const id = params?.patient_id;
  if (typeof id !== 'string' || !SAFE_ID.test(id)) {
    return undefined;
  }
  const number = params?.patient_number;
  return { patientId: id, patientNumber: typeof number === 'string' ? number : undefined };
}

export type TspiUploadTarget = 'patient_document' | 'knowledge';

export interface TspiUploadAction {
  target: TspiUploadTarget;
  filename: string;
  mime: string;
  dataB64: string;
  /** Form fields for TspiChat's upload route, in its names (camelCase). */
  fields: Record<string, string>;
}

const UPLOAD_INTENTS: Record<string, TspiUploadTarget> = {
  'tspi.upload_document': 'patient_document',
  'tspi.upload_knowledge': 'knowledge',
};
/** 100 MB of file as base64; the server applies the real limit (`tspi.uploads.maxBytes`). */
const MAX_B64 = Math.ceil((100 * 1024 * 1024 * 4) / 3);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined;

function uploadFields(
  target: TspiUploadTarget,
  p: Record<string, unknown>,
): Record<string, string> {
  const picked: Record<string, string | undefined> =
    target === 'patient_document'
      ? { patientId: text(p.patient_id), kind: text(p.kind), title: text(p.title) }
      : {
          kind: text(p.kind),
          title: text(p.title),
          collection: text(p.collection),
          evidenceLevel: text(p.evidence_level),
          replaces: text(p.replaces),
          citation:
            p.citation && typeof p.citation === 'object' ? JSON.stringify(p.citation) : undefined,
          attestedNoPatientData: p.attested_no_patient_data === true ? 'true' : undefined,
        };
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(picked)) {
    if (value !== undefined) {
      fields[key] = value;
    }
  }
  return fields;
}

/**
 * Recognizes a TSPI upload panel's Upload click (M08 patient document, M15 knowledge). The file
 * goes to TspiChat's own route and on to the TSPI Brain, never to the model.
 */
export function getTspiUpload(result: UIActionResult): TspiUploadAction | undefined {
  if (result.type !== 'intent') {
    return undefined;
  }
  const target = UPLOAD_INTENTS[result.payload.intent ?? ''];
  const params = result.payload.params;
  if (!target || !params) {
    return undefined;
  }
  const data = params.data_b64;
  const filename = text(params.filename);
  if (typeof data !== 'string' || !data || data.length > MAX_B64 || !BASE64.test(data)) {
    return undefined;
  }
  if (!filename) {
    return undefined;
  }
  const mime = text(params.mime) ?? 'application/octet-stream';
  return { target, filename, mime, dataB64: data, fields: uploadFields(target, params) };
}

/** The multipart body for TspiChat's upload route: the decoded file plus the form fields. */
export function tspiUploadForm(action: TspiUploadAction, conversationId: string): FormData {
  const binary = atob(action.dataB64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const form = new FormData();
  form.append('conversationId', conversationId);
  for (const [key, value] of Object.entries(action.fields)) {
    form.append(key, value);
  }
  form.append('file', new Blob([bytes], { type: action.mime }), action.filename);
  return form;
}

/** The Brain's or the route's problem code from a failed request (`{ error }`). */
export const tspiProblemCode = (error: unknown): string | undefined => {
  const data = (error as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : undefined;
};

export type TspiUploadErrorKey =
  | 'com_ui_tspi_upload_too_large'
  | 'com_ui_tspi_upload_type'
  | 'com_ui_tspi_upload_attest'
  | 'com_ui_tspi_upload_disabled'
  | 'com_ui_tspi_upload_patient_changed'
  | 'com_ui_tspi_action_forbidden'
  | 'com_ui_tspi_upload_error';

const UPLOAD_ERRORS: Record<string, TspiUploadErrorKey> = {
  too_large: 'com_ui_tspi_upload_too_large',
  unsupported_type: 'com_ui_tspi_upload_type',
  attestation_required: 'com_ui_tspi_upload_attest',
  uploads_disabled: 'com_ui_tspi_upload_disabled',
  NO_ACTIVE_PATIENT: 'com_ui_tspi_upload_patient_changed',
  PATIENT_CONTEXT_MISMATCH: 'com_ui_tspi_upload_patient_changed',
};

/** The localized message key for a failed TSPI upload (panel button or side panel). */
export const tspiUploadErrorKey = (error: unknown): TspiUploadErrorKey => {
  const known = UPLOAD_ERRORS[tspiProblemCode(error) ?? ''];
  if (known) {
    return known;
  }
  if (getResponseStatus(error) === 413) {
    return 'com_ui_tspi_upload_too_large';
  }
  if (getResponseStatus(error) === 403) {
    return 'com_ui_tspi_action_forbidden';
  }
  return 'com_ui_tspi_upload_error';
};

/** A TSPI intent this chat handles itself; never forwarded to the model, even when malformed. */
export function isTspiIntent(result: UIActionResult): boolean {
  return result.type === 'intent' && /^tspi\./.test(result.payload.intent ?? '');
}

export function getAttachmentFilename(disposition: string | undefined, fallback: string): string {
  const match = /filename="?([^";]+)"?/i.exec(disposition ?? '');
  return match?.[1] ?? fallback;
}

export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
