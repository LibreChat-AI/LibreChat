/**
 * TSPI Brain REST client for TspiChat's own server routes (M04).
 *
 * The PDF download (M11 report), the Confirm / Cancel click on a pending change, the Open click on a
 * patient and file uploads (M08 patient documents, M15 knowledge) do not go through the model or an
 * MCP tool. The route calls the Brain directly with a
 * token minted for the signed-in user with `aud=tspi-api`, which the Brain accepts without the
 * MCP's service key and which no tool call can carry. The token also carries the conversation
 * (`cnv`), so a Confirm or Open applies to the chat it was clicked in.
 *
 * Configuration: TSPI_BRAIN_URL (the same setting `tspi-user` provisioning uses).
 */
import type { TspiTokenUser } from '../auth/tspiMcpToken';
import { mintTspiMcpToken } from '../auth/tspiMcpToken';

export type TspiBrainErrorCode =
  | 'not_configured'
  | 'invalid'
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'unavailable';

/** A Brain refusal, with the Brain's stable problem code (e.g. CONFIRMATION_EXPIRED). */
export class TspiBrainError extends Error {
  readonly code: TspiBrainErrorCode;
  readonly status: number;
  readonly problem?: string;

  constructor(code: TspiBrainErrorCode, status: number, message: string, problem?: string) {
    super(message);
    this.name = 'TspiBrainError';
    this.code = code;
    this.status = status;
    this.problem = problem;
  }
}

export interface TspiBrainClientOptions {
  baseUrl?: string;
  conversationId?: string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface TspiConfirmation {
  confirmation_id: string;
  status: string;
  action_type: string;
  summary: string;
  result?: { status?: string; row_version?: number } | null;
}

/** The part of the Brain's `/api/v2/me` the chat reads. */
export interface TspiBrainMe {
  v1_role?: string;
  user_id?: string | null;
}

export interface TspiChatContext {
  conversation_id: string | null;
  patient: { id: string; patient_number: string } | null;
  opened_at: string | null;
}

/** One file for the Brain's multipart upload routes, with the form fields to send beside it. */
export interface TspiBrainUpload {
  buffer: Buffer;
  filename: string;
  mime: string;
  fields: Record<string, string>;
}

/** The part of the Brain's patient-document answer the chat reads (M08). */
export interface TspiBrainDocument {
  id: string;
  duplicate?: boolean;
  current_version?: { ingestion_status?: string } | null;
}

/** The part of the Brain's knowledge-source answer the chat reads (M15). */
export interface TspiBrainKnowledgeSource {
  id: string;
  stage?: string;
  duplicate?: boolean;
  title?: string;
  kind?: string;
  version?: number;
  status?: string;
  collection?: string;
  needs_phi_ack?: boolean;
  review_reason?: string | null;
  created_at?: string | null;
}

/** One managed web search site, as the Brain returns it. */
export interface TspiBrainWebDomain {
  id: string;
  domain: string;
  label?: string | null;
  active: boolean;
  row_version?: number;
  updated_at?: string | null;
}

/** The Brain's `GET /api/v2/web/domains`. */
export interface TspiBrainWebDomains {
  domains: TspiBrainWebDomain[];
  effective: string[];
  source: 'database' | 'environment';
  environment_default?: string[];
  web_search_enabled?: boolean;
  site_search_enabled?: boolean;
}

export function brainUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const url = (env.TSPI_BRAIN_URL || '').trim();
  return url ? url.replace(/\/+$/, '') : null;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/i;
const SAFE_FILE = /^[A-Za-z0-9._-]{1,128}\.pdf$/;

function statusCode(status: number): TspiBrainErrorCode {
  if (status === 400 || status === 422) return 'invalid';
  if (status === 404) return 'not_found';
  if (status === 401 || status === 403) return 'forbidden';
  if (status === 409) return 'conflict';
  return 'unavailable';
}

/**
 * Declared explicitly: the package build emits declarations with `isolatedDeclarations`, so an
 * exported function needs an explicit return type.
 */
export interface TspiBrainClient {
  /** An M11 report's PDF, made and stored by the Brain. */
  getReportPdf(reportId: string): Promise<{ filename: string; buffer: Buffer }>;
  /** The Brain's view of the user (`v1_role`, memberships). */
  getMe(): Promise<TspiBrainMe>;
  /** The Open click: binds this conversation to the patient. */
  openPatient(patientId: string): Promise<TspiChatContext>;
  /** The Confirm or Cancel click on a pending change. */
  decideConfirmation(
    id: string,
    decision: 'confirm' | 'cancel',
    payloadSha256: string,
  ): Promise<TspiConfirmation>;
  /** A document for the patient open in this conversation (M08). */
  uploadPatientDocument(file: TspiBrainUpload): Promise<TspiBrainDocument>;
  /** A knowledge document; it waits for a knowledge reviewer before it is used (M15). */
  uploadKnowledge(file: TspiBrainUpload): Promise<TspiBrainKnowledgeSource>;
  /** The user's own knowledge uploads, newest first, with their stage (M15). */
  listMyKnowledge(limit?: number): Promise<{ items: TspiBrainKnowledgeSource[] }>;
  /** The sites the web evidence search may return, and the list in use now. */
  listWebDomains(): Promise<TspiBrainWebDomains>;
  /** Add a site, or turn a disabled one back on. */
  addWebDomain(domain: string, label?: string): Promise<TspiBrainWebDomain>;
  /** Enable or disable a site, or change its label. */
  updateWebDomain(
    domain: string,
    change: { active?: boolean; label?: string },
  ): Promise<TspiBrainWebDomain>;
}

const UPLOAD_TIMEOUT_MS = 120_000;

function formOf(file: TspiBrainUpload): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(file.fields)) {
    form.append(key, value);
  }
  form.append('file', new Blob([new Uint8Array(file.buffer)], { type: file.mime }), file.filename);
  return form;
}

export function createTspiBrainClient(
  user: TspiTokenUser,
  options: TspiBrainClientOptions = {},
): TspiBrainClient {
  const baseUrl = options.baseUrl?.replace(/\/+$/, '') || brainUrlFromEnv();
  const doFetch = options.fetch ?? fetch;

  async function send(
    method: string,
    path: string,
    body?: unknown,
    accept = 'application/json',
    timeoutMs = options.timeoutMs ?? 30_000,
  ): Promise<Response> {
    if (!baseUrl) {
      throw new TspiBrainError('not_configured', 503, 'TSPI_BRAIN_URL is not set');
    }
    const token = mintTspiMcpToken(user, Date.now(), {
      audience: 'api',
      conversationId: options.conversationId,
    });
    const form = body instanceof FormData;
    let payload: BodyInit | undefined;
    if (form) {
      payload = body;
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: accept,
          ...(body === undefined || form ? {} : { 'Content-Type': 'application/json' }),
        },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new TspiBrainError('unavailable', 502, 'TSPI Brain is unreachable');
    }
    if (!res.ok) {
      let problem: string | undefined;
      let detail = res.statusText;
      try {
        const data = (await res.json()) as { code?: string; detail?: unknown };
        problem = typeof data.code === 'string' ? data.code : undefined;
        if (typeof data.detail === 'string') detail = data.detail;
      } catch {
        // not JSON
      }
      // Never echo the token.
      throw new TspiBrainError(statusCode(res.status), res.status, detail, problem);
    }
    return res;
  }

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await (await send(method, path, body)).json()) as T;
  }

  async function postForm<T>(path: string, file: TspiBrainUpload): Promise<T> {
    const res = await send('POST', path, formOf(file), 'application/json', UPLOAD_TIMEOUT_MS);
    return (await res.json()) as T;
  }

  return {
    /**
     * An M11 report's PDF, made and stored by the Brain (WeasyPrint, English or Thai). The Brain
     * checks the audience (physician report: clinic only) and the identity projection.
     */
    getReportPdf: async (reportId: string): Promise<{ filename: string; buffer: Buffer }> => {
      if (!SAFE_ID.test(reportId)) {
        throw new TspiBrainError('invalid', 400, 'Invalid report id');
      }
      const res = await send(
        'GET',
        `/api/v2/reports/${encodeURIComponent(reportId)}/pdf`,
        undefined,
        'application/pdf',
      );
      const match = /filename="?([^";]+)"?/i.exec(res.headers.get('content-disposition') ?? '');
      const filename =
        match?.[1] && SAFE_FILE.test(match[1]) ? match[1] : `TSPI-report-${reportId}.pdf`;
      return { filename, buffer: Buffer.from(await res.arrayBuffer()) };
    },
    /** The Brain's view of the user (`v1_role`, memberships). */
    getMe: () => call<TspiBrainMe>('GET', '/api/v2/me'),
    /** The Open click: binds this conversation to the patient. */
    openPatient: (patientId: string) => {
      if (!SAFE_ID.test(patientId)) {
        return Promise.reject(new TspiBrainError('invalid', 400, 'Invalid patient id'));
      }
      return call<TspiChatContext>('PUT', '/api/v2/chat-contexts/current', {
        patient_id: patientId,
      });
    },
    /** The Confirm or Cancel click on a pending change. */
    decideConfirmation: (id: string, decision: 'confirm' | 'cancel', payloadSha256: string) => {
      if (!SAFE_ID.test(id) || !SHA256.test(payloadSha256)) {
        return Promise.reject(new TspiBrainError('invalid', 400, 'Invalid confirmation'));
      }
      return call<TspiConfirmation>('POST', `/api/v2/confirmations/${encodeURIComponent(id)}`, {
        decision,
        payload_sha256: payloadSha256,
      });
    },
    /** A document for the patient open in this conversation (M08). */
    uploadPatientDocument: (file: TspiBrainUpload) =>
      postForm<TspiBrainDocument>('/api/v2/chat-contexts/current/documents', file),
    /** A knowledge document; it waits for a knowledge reviewer before it is used (M15). */
    uploadKnowledge: (file: TspiBrainUpload) =>
      postForm<TspiBrainKnowledgeSource>('/api/v2/knowledge/documents', file),
    /** The user's own knowledge uploads, newest first, with their stage (M15). */
    listMyKnowledge: (limit = 20) =>
      call<{ items: TspiBrainKnowledgeSource[] }>(
        'GET',
        `/api/v2/knowledge/documents?mine=true&limit=${Math.max(1, Math.min(limit, 50))}`,
      ),
    listWebDomains: () => call<TspiBrainWebDomains>('GET', '/api/v2/web/domains'),
    addWebDomain: (domain: string, label?: string) =>
      call<TspiBrainWebDomain>(
        'POST',
        '/api/v2/web/domains',
        label ? { domain, label } : { domain },
      ),
    updateWebDomain: (domain: string, change: { active?: boolean; label?: string }) =>
      call<TspiBrainWebDomain>(
        'PATCH',
        `/api/v2/web/domains/${encodeURIComponent(domain)}`,
        change,
      ),
  };
}
