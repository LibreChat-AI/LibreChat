/**
 * TspiChat's upload routes to the TSPI Brain (M08, M15).
 *
 * The upload panels (`tspi_upload_document` for the open patient's own documents,
 * `tspi_upload_knowledge` for shared TSPI knowledge) read the file in the browser and post it as
 * an intent; the browser sends it here as multipart, and this module checks it and passes it to
 * the Brain with an aud=tspi-api token for the conversation. The model never receives the file or
 * its name: the chat tells it only the id the Brain returns.
 *
 * Limits come from `tspi.uploads` in librechat.yaml (`tspiUploadLimits`).
 */
import type { TTspiConfig } from 'librechat-data-provider';
import type { TspiTokenUser } from '../auth/tspiMcpToken';
import type { TspiBrainUpload } from './brainClient';
import type { TspiActionDeps } from './actions';
import { TspiBrainError } from './brainClient';
import { brainFor } from './actions';

export const TSPI_UPLOAD_DEFAULT_MAX_BYTES: number = 20 * 1024 * 1024;

export interface TspiUploadLimits {
  documents: boolean;
  knowledge: boolean;
  maxBytes: number;
}

/** What the upload routes allow, from `tspi.uploads`; the defaults keep patient uploads on. */
export function tspiUploadLimits(config?: TTspiConfig | null): TspiUploadLimits {
  const uploads = config?.uploads;
  return {
    documents: uploads?.enabled ?? true,
    knowledge: uploads?.knowledgeEnabled ?? false,
    maxBytes: uploads?.maxBytes ?? TSPI_UPLOAD_DEFAULT_MAX_BYTES,
  };
}

/** The file as multer's memory storage hands it over. */
export interface TspiUploadFile {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

export interface TspiDocumentUploadInput {
  conversationId?: unknown;
  patientId?: unknown;
  kind?: unknown;
  title?: unknown;
}

export interface TspiKnowledgeUploadInput {
  conversationId?: unknown;
  kind?: unknown;
  title?: unknown;
  collection?: unknown;
  evidenceLevel?: unknown;
  replaces?: unknown;
  citation?: unknown;
  attestedNoPatientData?: unknown;
}

/** What the browser gets back, and the only thing the model is told: an id and a stage. */
export interface TspiUploadReceipt {
  target: 'patient_document' | 'knowledge';
  id: string;
  stage: string;
  duplicate: boolean;
}

const DOCUMENT_KINDS = new Set(['lab', 'prescription', 'imaging', 'discharge', 'note', 'other']);
const KNOWLEDGE_KINDS = new Set([
  'research',
  'guideline',
  'module',
  'product',
  'safety',
  'dosing',
  'faq',
  'doc',
]);
const COLLECTIONS = new Set(['approved', 'external']);
const EVIDENCE_LEVELS = new Set([
  'registry',
  'official',
  'monograph',
  'reference',
  'external',
  'unrated',
]);
const CITATION_FIELDS = ['authors', 'year', 'publisher', 'doi', 'url'] as const;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  docx: DOCX,
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
};
const DOCUMENT_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg', DOCX]);
const KNOWLEDGE_MIMES = new Set([...DOCUMENT_MIMES, 'text/markdown', 'text/plain']);
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

const invalid = (message: string, problem?: string) =>
  new TspiBrainError('invalid', 400, message, problem);

const optionalText = (value: unknown, max: number, field: string): string | undefined => {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > max) {
    throw invalid(`Invalid ${field}`);
  }
  return value.trim() || undefined;
};

const oneOf = (value: unknown, allowed: Set<string>, field: string): string | undefined => {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw invalid(`Invalid ${field}`);
  }
  return value;
};

/** A plain file name: no path, no control characters, at most 255 characters. */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = Array.from(base)
    .filter((ch) => ch !== '"' && ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
    .join('')
    .trim();
  return (clean || 'upload').slice(-255);
}

/** The file's type from its declared MIME type, else its extension; refused if not allowed. */
function fileType(file: TspiUploadFile, allowed: Set<string>, maxBytes: number): string {
  if (!file?.buffer?.length) {
    throw invalid('The file is empty', 'empty_file');
  }
  if (file.size > maxBytes || file.buffer.length > maxBytes) {
    throw new TspiBrainError('invalid', 413, 'The file is too large', 'too_large');
  }
  const declared = (file.mimetype || '').toLowerCase().split(';')[0].trim();
  if (allowed.has(declared)) {
    return declared;
  }
  const ext = (safeFilename(file.originalname).split('.').pop() ?? '').toLowerCase();
  const guessed = MIME_BY_EXT[ext];
  if (guessed && allowed.has(guessed)) {
    return guessed;
  }
  throw invalid('This type of file is not accepted', 'unsupported_type');
}

function citationOf(value: unknown): Record<string, string> | undefined {
  let raw = value;
  if (typeof raw === 'string') {
    if (!raw.trim()) {
      return undefined;
    }
    try {
      raw = JSON.parse(raw);
    } catch {
      throw invalid('Invalid citation');
    }
  }
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('Invalid citation');
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(raw as Record<string, unknown>)) {
    if (!(CITATION_FIELDS as readonly string[]).includes(key)) {
      throw invalid('Invalid citation');
    }
    const text = optionalText(item, 1000, 'citation');
    if (text) {
      out[key] = text;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

const isTrue = (value: unknown): boolean => value === true || value === 'true';

/**
 * A patient document for the patient open in this chat (M08). `patientId` is the patient the
 * panel was shown for: the Brain refuses (PATIENT_CONTEXT_MISMATCH) if another one was opened.
 */
export async function uploadTspiDocument(
  user: TspiTokenUser,
  input: TspiDocumentUploadInput,
  file: TspiUploadFile,
  limits: TspiUploadLimits,
  deps: TspiActionDeps,
): Promise<TspiUploadReceipt> {
  if (!limits.documents) {
    throw new TspiBrainError('forbidden', 403, 'Uploads are turned off', 'uploads_disabled');
  }
  const mime = fileType(file, DOCUMENT_MIMES, limits.maxBytes);
  const patientId = optionalText(input.patientId, 64, 'patient');
  if (patientId && !SAFE_ID.test(patientId)) {
    throw invalid('Invalid patient');
  }
  const fields: Record<string, string | undefined> = {
    kind: oneOf(input.kind, DOCUMENT_KINDS, 'kind') ?? 'lab',
    title: optionalText(input.title, 300, 'title'),
    patient_id: patientId,
  };
  const brain = await brainFor(user, input.conversationId, deps);
  const doc = await brain.uploadPatientDocument(upload(file, mime, fields));
  return {
    target: 'patient_document',
    id: doc.id,
    stage: doc.current_version?.ingestion_status ?? 'queued',
    duplicate: doc.duplicate === true,
  };
}

/**
 * A knowledge document (M15). The uploader must confirm it holds no patient's details; the Brain
 * puts a doctor's upload in `pending` and nothing is published without a reviewer's click.
 */
export async function uploadTspiKnowledge(
  user: TspiTokenUser,
  input: TspiKnowledgeUploadInput,
  file: TspiUploadFile,
  limits: TspiUploadLimits,
  deps: TspiActionDeps,
): Promise<TspiUploadReceipt> {
  if (!limits.knowledge) {
    throw new TspiBrainError(
      'forbidden',
      403,
      'Knowledge uploads are turned off',
      'uploads_disabled',
    );
  }
  if (!isTrue(input.attestedNoPatientData)) {
    throw invalid('Confirm the document has no patient details', 'attestation_required');
  }
  const mime = fileType(file, KNOWLEDGE_MIMES, limits.maxBytes);
  const title = optionalText(input.title, 300, 'title');
  if (!title) {
    throw invalid('A title is required', 'title_required');
  }
  const replaces = optionalText(input.replaces, 64, 'replaces');
  if (replaces && !SAFE_ID.test(replaces)) {
    throw invalid('Invalid replaces');
  }
  const citation = citationOf(input.citation);
  const fields: Record<string, string | undefined> = {
    title,
    kind: oneOf(input.kind, KNOWLEDGE_KINDS, 'kind') ?? 'doc',
    collection: oneOf(input.collection, COLLECTIONS, 'collection'),
    evidence_level: oneOf(input.evidenceLevel, EVIDENCE_LEVELS, 'evidence level'),
    replaces,
    citation: citation ? JSON.stringify(citation) : undefined,
    attested_no_patient_data: 'true',
  };
  const brain = await brainFor(user, input.conversationId, deps, { optionalConversation: true });
  const source = await brain.uploadKnowledge(upload(file, mime, fields));
  return {
    target: 'knowledge',
    id: source.id,
    stage: source.stage ?? 'queued',
    duplicate: source.duplicate === true,
  };
}

/** One of the user's knowledge uploads as the side panel shows it. */
export interface TspiKnowledgeItem {
  id: string;
  title: string;
  kind: string;
  version: number;
  collection: string;
  stage: string;
  needsPhiAck: boolean;
  reviewReason: string | null;
  createdAt: string | null;
}

/** The side panel's list: the user's own knowledge uploads with their stage (M15). */
export async function listTspiKnowledge(
  user: TspiTokenUser,
  limits: TspiUploadLimits,
  deps: TspiActionDeps,
): Promise<TspiKnowledgeItem[]> {
  if (!limits.knowledge) {
    throw new TspiBrainError(
      'forbidden',
      403,
      'Knowledge uploads are turned off',
      'uploads_disabled',
    );
  }
  const brain = await brainFor(user, undefined, deps, { optionalConversation: true });
  const { items } = await brain.listMyKnowledge(20);
  return (items ?? []).map((s) => ({
    id: s.id,
    title: s.title ?? '',
    kind: s.kind ?? 'doc',
    version: s.version ?? 1,
    collection: s.collection ?? 'pending',
    stage: s.stage ?? 'queued',
    needsPhiAck: s.needs_phi_ack === true,
    reviewReason: s.review_reason ?? null,
    createdAt: s.created_at ?? null,
  }));
}

function upload(
  file: TspiUploadFile,
  mime: string,
  fields: Record<string, string | undefined>,
): TspiBrainUpload {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      kept[key] = value;
    }
  }
  return { buffer: file.buffer, filename: safeFilename(file.originalname), mime, fields: kept };
}
