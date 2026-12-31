import type { TDefaultLLMDeliveryPathConfig } from '../file-config';
import type { CodeEnvRef, CodeEnvRefMap } from '../codeEnvRef';
import { EToolResources } from './tools';

export enum FileSources {
  local = 'local',
  firebase = 'firebase',
  azure = 'azure',
  azure_blob = 'azure_blob',
  openai = 'openai',
  s3 = 's3',
  cloudfront = 'cloudfront',
  vectordb = 'vectordb',
  execute_code = 'execute_code',
  mistral_ocr = 'mistral_ocr',
  azure_mistral_ocr = 'azure_mistral_ocr',
  vertexai_mistral_ocr = 'vertexai_mistral_ocr',
  text = 'text',
  document_parser = 'document_parser',
}

export const checkOpenAIStorage = (source: string) =>
  source === FileSources.openai || source === FileSources.azure;

export enum FileContext {
  avatar = 'avatar',
  unknown = 'unknown',
  agents = 'agents',
  /** Stored file context; no new uploads use it. */
  assistants = 'assistants',
  execute_code = 'execute_code',
  execute_code_snapshot = 'execute_code_snapshot',
  image_generation = 'image_generation',
  /** A copy of a picture that an agent looked at, kept to show it in the chat. */
  viewed_image = 'viewed_image',
  /** Stored file context; no new output uses it. */
  assistants_output = 'assistants_output',
  message_attachment = 'message_attachment',
  run_artifact = 'run_artifact',
  skill_file = 'skill_file',
  filename = 'filename',
  updatedAt = 'updatedAt',
  source = 'source',
  filterSource = 'filterSource',
  context = 'context',
  bytes = 'bytes',
}

/** Structural type for a compiled matcher: a native `RegExp` or a linear-time engine both satisfy it. Only `test` is ever called on `supportedMimeTypes`. */
export type RegexLike = { test(input: string): boolean };

export type EndpointFileConfig = {
  disabled?: boolean;
  fileLimit?: number;
  fileSizeLimit?: number;
  totalSizeLimit?: number;
  supportedMimeTypes?: RegexLike[];
  defaultLLMDeliveryPath?: TDefaultLLMDeliveryPathConfig;
  legacyFileUploadUX?: boolean;
  /** Delivers the text extracted at upload for a file routed to tools (`none`) on a turn that
   *  runs no tool able to read it. Off by default, which leaves such a file out of the prompt. */
  textFallbackWithoutTools?: boolean;
};

/** Conversion and resource bounds for server-side PPTX EMF/WMF metafile previews. */
export type PptxMetafileConfig = {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  maxRecords?: number;
  maxCanvasDimension?: number;
  maxSvgBytes?: number;
  maxTotalSvgBytes?: number;
  maxConvertMs?: number;
  maxStartupMs?: number;
  maxIdleWorkers?: number;
  idleWorkerMs?: number;
};

export type FileConfig = {
  /** Set false to keep files with vector or code copies. */
  retainedFileCleanup?: boolean;
  deletionRetryLimit?: number;
  vectorOwnershipTrackingStart?: string;
  vectorDeletionConcurrency?: number;
  vectorUploadSettleHours?: number;
  endpoints: {
    [key: string]: EndpointFileConfig;
  };
  skills?: {
    /** Maximum concurrent blob deletions during failed archive import cleanup. */
    importCleanupConcurrency?: number;
    /** Maximum concurrent blob deletions during whole-Skill cleanup. */
    deletionCleanupConcurrency?: number;
    fileSizeLimit?: number;
  };
  pptxMetafile?: PptxMetafileConfig;
  fileTokenLimit?: number;
  /** Maximum aggregate model-bound attachment bytes admitted into one agent turn. */
  fileContextSizeLimit?: number;
  /** Maximum aggregate extracted-text characters admitted into one agent turn. */
  fileContextCharLimit?: number;
  serverFileSizeLimit?: number;
  avatarSizeLimit?: number;
  clientImageResize?: {
    enabled?: boolean;
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
    /** Set when `enabled` came from the admin config, in which case it wins over the user's setting */
    enforced?: boolean;
  };
  ocr?: {
    supportedMimeTypes?: RegexLike[];
  };
  text?: {
    supportedMimeTypes?: RegexLike[];
    allowWindows1252Fallback?: boolean;
  };
  stt?: {
    supportedMimeTypes?: RegexLike[];
  };
  checkType?: (fileType: string, supportedTypes: RegexLike[]) => boolean;
  defaultLLMDeliveryPath?: TDefaultLLMDeliveryPathConfig;
  legacyFileUploadUX?: boolean;
  /** Delivers the text extracted at upload for a file routed to tools (`none`) on a turn that
   *  runs no tool able to read it. Off by default, which leaves such a file out of the prompt. */
  textFallbackWithoutTools?: boolean;
};

export type FileConfigInput = {
  /** Set false to keep files with vector or code copies. */
  retainedFileCleanup?: boolean;
  deletionRetryLimit?: number;
  vectorOwnershipTrackingStart?: string;
  vectorDeletionConcurrency?: number;
  vectorUploadSettleHours?: number;
  endpoints?: {
    [key: string]: EndpointFileConfig;
  };
  skills?: {
    /** Maximum concurrent blob deletions during failed archive import cleanup. */
    importCleanupConcurrency?: number;
    /** Maximum concurrent blob deletions during whole-Skill cleanup. */
    deletionCleanupConcurrency?: number;
    fileSizeLimit?: number;
  };
  pptxMetafile?: PptxMetafileConfig;
  serverFileSizeLimit?: number;
  avatarSizeLimit?: number;
  fileContextSizeLimit?: number;
  fileContextCharLimit?: number;
  clientImageResize?: {
    enabled?: boolean;
    maxWidth?: number;
    maxHeight?: number;
    quality?: number;
  };
  ocr?: {
    supportedMimeTypes?: string[];
  };
  text?: {
    supportedMimeTypes?: string[];
    allowWindows1252Fallback?: boolean;
  };
  stt?: {
    supportedMimeTypes?: string[];
  };
  checkType?: (fileType: string, supportedTypes: RegexLike[]) => boolean;
  defaultLLMDeliveryPath?: TDefaultLLMDeliveryPathConfig;
  legacyFileUploadUX?: boolean;
  /** Delivers the text extracted at upload for a file routed to tools (`none`) on a turn that
   *  runs no tool able to read it. Off by default, which leaves such a file out of the prompt. */
  textFallbackWithoutTools?: boolean;
};

/** The immutable origin of a file explicitly published from an agent execution. */
export type RunFileProvenance = {
  runId: string;
  executionId: string;
  agentId: string;
  parentExecutionId?: string;
  parentAgentId?: string;
  recipientAgentIds?: string[];
  sourceFileId: string;
  publishedAt: string;
  inputFileIds: string[];
};

/** Provenance of an embedded MCP binary resource persisted for code execution. */
export type MCPFileTransferMetadata = {
  serverName: string;
  toolName: string;
  uri?: string;
  sha256: string;
  sandboxFilename?: string;
};

/** Shared wire bound, not a deployment setting. */
export const MAX_FILE_TEXT_PREVIEW_LENGTH = 240;
/** Identifies the bytes of one generated attachment when its file ID is reused. */
export type CodeOutputProvenance = {
  messageId: string;
  sha256: string;
};

/** One-based inclusive ranges, bounded even when every other page is empty. */
export type PdfGaps = {
  total: number;
  missing: number;
  ranges: number[][];
};

/** Keep the chip tooltip and the model note short. */
export const MAX_PDF_GAP_RANGES = 3;

export function formatPdfPages(
  gaps: PdfGaps,
  range: (start: number, end: number) => string,
): string {
  if (!Array.isArray(gaps.ranges) || gaps.ranges.length > MAX_PDF_GAP_RANGES) return '';
  const pages: string[] = [];
  let shown = 0;
  for (const pair of gaps.ranges) {
    if (!Array.isArray(pair)) return '';
    const [start, end] = pair;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return '';
    if (start < 1 || end < start || end > gaps.total) return '';
    shown += end - start + 1;
    pages.push(start === end ? String(start) : range(start, end));
  }
  if (!pages.length) return '';
  return pages.join(', ') + (shown < gaps.missing ? ', …' : '');
}

export type TFile = {
  _id?: string;
  __v?: number;
  user: string;
  tenantId?: string;
  storageRegion?: string;
  storageKey?: string;
  conversationId?: string;
  message?: string;
  file_id: string;
  temp_file_id?: string;
  bytes: number;
  embedded: boolean;
  /** Every vector namespace has been tracked since this record was inserted. */
  embeddingOwnersComplete?: boolean;
  /** Insert-time proof, trusted only after the deployment rollout cutoff. */
  embeddingOwnersTrackedAt?: string | Date;
  filename: string;
  originalName?: string;
  filepath: string;
  object: 'file';
  type: string;
  usage: number;
  context?: FileContext;
  source?: FileSources;
  filterSource?: FileSources;
  width?: number;
  height?: number;
  expiresAt?: string | Date;
  expiredAt?: string | Date | null;
  preview?: string;
  text?: string;
  pdfGaps?: PdfGaps;
  /** Bounded display-only snippet, never editable source text. */
  textPreview?: string;
  /**
   * Format of the `text` field. `'html'` means the backend produced
   * a sanitized full-document HTML preview the client may inject as
   * `index.html` inside the office artifact iframe. `'text'` (or
   * `undefined` for legacy records) is plain text and MUST NOT be
   * injected as HTML — render through the markdown/escaping path.
   * See Codex P1 review on PR #12934.
   */
  textFormat?: 'html' | 'text' | null;
  /**
   * Lifecycle of the inline preview rendered from `text`. `'pending'`
   * while background HTML extraction is in flight (deferred-preview
   * code-execution flow), `'ready'` once `text`/`textFormat` are set,
   * `'failed'` if extraction errored or hit the 60s ceiling. `undefined`
   * for legacy records and for files that never expect a preview —
   * clients MUST treat that as `'ready'`.
   */
  status?: 'pending' | 'ready' | 'failed';
  /**
   * Short machine-readable failure reason when `status === 'failed'`.
   * Suitable for tooltip text but not user-facing prose.
   */
  previewError?: string;
  metadata?: {
    runFile?: RunFileProvenance;
    codeOutput?: CodeOutputProvenance;
    mcpFileTransfer?: MCPFileTransferMetadata;
    /** `file_id` of the image this one is an area edit of. */
    editedFrom?: string;
    fileIdentifier?: string;
    /**
     * Structured form of `fileIdentifier`. Persisted alongside the
     * legacy string during the dual-write transition; readers should
     * resolve via `resolveCodeEnvRef`.
     */
    codeEnvRef?: CodeEnvRef;
    codeEnvRefs?: CodeEnvRefMap;
    /** Non-owning provenance. Never reused or deleted as a stored copy. */
    codeEnvSource?: CodeEnvRef;
    /** Dispatch-order stamp for the current source artifact generation. */
    sourceDispatchedAt?: number;
    /** Vector namespaces this file has been embedded into. */
    embeddedEntities?: string[];
    /** Search remains a destination even after its vectors are cleared. */
    searchDestination?: boolean;
    /** Code remains a destination after a confirmed copy deletion. */
    codeDestination?: boolean;
    /** The user named this destination, so absent ones were declined. */
    destinationChosen?: boolean;
    /** The type the delivery route was resolved against, when conversion changed it. */
    routingMimeType?: string;
    /** Copies already placed in attached workspaces; see `TFileWorkspaceImports`. */
    workspaceImports?: TFileWorkspaceImports;
  };
  llmDeliveryPath?: 'provider' | 'text' | 'none';
  createdAt?: string | Date;
  updatedAt?: string | Date;
};

/** One copy of a file placed in an attached workspace. */
export interface TFileWorkspaceImport {
  sha256: string;
  /** Workspace-relative path the copy was written to. */
  path: string;
}

/**
 * Lets a later turn skip files an attached workspace already holds without another read.
 * `digest` describes the stored code-environment object the copies were made from, keyed by
 * that object so a re-upload is hashed again; `targets` is keyed by an opaque digest of the
 * conversation, machine, workspace and checkout the copy was written to.
 */
export interface TFileWorkspaceImports {
  digest?: { source: string; sha256: string; bytes: number };
  targets?: Record<string, TFileWorkspaceImport>;
}

export type TFileUpload = TFile & {
  temp_file_id: string;
  /** Safe translation key or notice returned when fallback text extraction fails or yields no readable text. */
  warning?: string;
};

/**
 * Shape returned by `GET /api/files/:file_id/preview`. The deferred-
 * preview code-execution flow polls this until status is terminal:
 *   - `pending`: HTML extraction is still running. No `text`.
 *   - `ready`: extraction succeeded; `text` + `textFormat` populated
 *     iff the file produced inline preview content (binary/oversized
 *     files reach `ready` with no text — render download-only).
 *   - `failed`: extraction errored or hit the 60s ceiling;
 *     `previewError` carries the short reason (`timeout`,
 *     `parser-error`, `orphaned`, etc.).
 *
 * Legacy records pre-dating the field are surfaced as `'ready'` server-
 * side so existing attachments keep rendering normally.
 */
export type TFilePreview = {
  file_id: string;
  status: 'pending' | 'ready' | 'failed';
  text?: string;
  textFormat?: 'html' | 'text' | null;
  previewError?: string;
};

export type AvatarUploadResponse = {
  url: string;
};

export type FileDownloadURLResponse = {
  url: string;
  filename: string;
  type: string;
  metadata: Partial<TFile>;
};

export type SpeechToTextResponse = {
  text: string;
};

export type VoiceResponse = string[];

export type UploadMutationOptions = {
  onSuccess?: (data: TFileUpload, variables: FormData, context?: unknown) => void;
  onMutate?: (variables: FormData) => void | Promise<unknown>;
  onError?: (error: unknown, variables: FormData, context?: unknown) => void;
};

export type UploadAvatarOptions = {
  onSuccess?: (data: AvatarUploadResponse, variables: FormData, context?: unknown) => void;
  onMutate?: (variables: FormData) => void | Promise<unknown>;
  onError?: (error: unknown, variables: FormData, context?: unknown) => void;
};

export type SpeechToTextOptions = {
  onSuccess?: (data: SpeechToTextResponse, variables: FormData, context?: unknown) => void;
  onMutate?: (variables: FormData) => void | Promise<unknown>;
  onError?: (error: unknown, variables: FormData, context?: unknown) => void;
};

export type TextToSpeechOptions = {
  onSuccess?: (data: ArrayBuffer, variables: FormData, context?: unknown) => void;
  onMutate?: (variables: FormData) => void | Promise<unknown>;
  onError?: (error: unknown, variables: FormData, context?: unknown) => void;
};

export type VoiceOptions = {
  onSuccess?: (data: VoiceResponse, variables: unknown, context?: unknown) => void;
  onMutate?: () => void | Promise<unknown>;
  onError?: (error: unknown, variables: unknown, context?: unknown) => void;
};

export type TFilesUsageBody = {
  file_ids: string[];
};

export type TFilesUsageResponse = {
  /** Count of queued uploads whose TTL hold was extended. */
  held: number;
};

export type FileCatalogView = 'all' | 'images' | 'documents';
export type FileCatalogFilter = { search: string; view: FileCatalogView };
export type FileListSortBy = 'updatedAt' | 'filename' | 'bytes';
export type FileListSortOrder = 'asc' | 'desc';
export type TrashSortBy = 'trashedAt';
export type FileListFilter = {
  search?: string;
  source?: string;
  context?: string;
  sortBy?: FileListSortBy;
  sortOrder?: FileListSortOrder;
};
export type FileListQueryParams = FileListFilter & {
  cursor?: string;
  limit?: number;
};
export type FileListFacets = {
  sources: Array<string | null>;
  contexts: Array<string | null>;
};
export type FilePageOptions = { limit?: number; before?: { time: number; id: string } };
export type FilePage<T> = { files: T[]; nextCursor: string | null };
export type FileListPage = FilePage<TFile> & {
  total?: number;
  facets?: FileListFacets;
};
export type TrashListQueryParams = {
  cursor?: string;
  limit?: number;
  search?: string;
  sortOrder?: FileListSortOrder;
  /** Opts into opaque base64url cursor emission on GET /api/files/trash. */
  paged?: boolean;
};
export type TrashPage = FilePage<TrashedFile> & {
  total?: number;
};

export type AgentFileEntry = TFile | (Pick<TFile, 'file_id' | 'filename'> & { trashed: true });

export type TrashedFile = Pick<
  TFile,
  'file_id' | 'filename' | 'originalName' | 'bytes' | 'type' | 'context'
> & {
  trashedAt: string;
  purgeAfter: string;
  /** Set once deleting for good has started: still running, or failed. */
  deletion?: 'running' | 'failed';
  /** Set when a failed purge can still be restored after reuse and backing storage verification. */
  restorable?: boolean;
  /** Set when a failed purge could not be verified within the list budget; Restore verifies on demand. */
  unverified?: boolean;
};

/** Why an account was kept: some of its files could not be removed. */
export type AccountFilesFailure = {
  code: 'ACCOUNT_FILES_LOCKED' | 'ACCOUNT_FILES_NOT_DELETED' | 'ACCOUNT_FILES_BLOCKED';
  /** All affected files; `filenames` lists only the first few. */
  count: number;
  filenames: string[];
  /** Set when every file is locked by an upload that ends on its own. */
  until?: string;
};

export type DeleteFilesResponse = {
  message: string;
  result?: Record<string, unknown>;
  deletedFileIds?: string[];
  failedFileIds?: string[];
  /** Files moved to Trash instead of being deleted. */
  trashedFileIds?: string[];
  /** The failed files that an upload still holds. */
  lockedFiles?: FileLock[];
  /** The failed files this server is not set up to delete. An administrator has to act. */
  blockedFileIds?: string[];
};

/** Why a file in Trash was not deleted, when only an administrator can change that. */
export type TrashPurgeFailure = { code: 'FILE_CLEANUP_BLOCKED' };

/** A file that is kept because an upload still holds it. */
export type FileLock = {
  file_id: string;
  /** When it can be deleted at the latest. Without it, an admin may have to release the file. */
  until?: string;
};

export type BatchFile = {
  file_id: string;
  filepath: string;
  storageRegion?: string;
  storageKey?: string;
  embedded: boolean;
  source: FileSources;
  temp_file_id?: string;
};

export type DeleteFilesBody = {
  files: BatchFile[];
  agent_id?: string;
  tool_resource?: EToolResources;
};

export type DeleteMutationOptions = {
  onSuccess?: (data: DeleteFilesResponse, variables: DeleteFilesBody, context?: unknown) => void;
  onMutate?: (variables: DeleteFilesBody) => void | Promise<unknown>;
  onError?: (error: unknown, variables: DeleteFilesBody, context?: unknown) => void;
  /** Suppresses the result toasts. Background cleanup runs on a timer the user never asked for,
   * and a storage failure that keeps failing would otherwise announce itself on every retry. */
  silent?: boolean;
};

export type FileTrashResult = { changed: string[]; failed: string[]; lockedFiles?: FileLock[] };
