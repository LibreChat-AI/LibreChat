import i18n from 'i18next';
import { isInlineablePastedText } from '@librechat/chat';
import {
  Tools,
  LocalStorageKeys,
  megabyte,
  Providers,
  QueryKeys,
  inferMimeType,
  EToolResources,
  EModelEndpoint,
  retrievalMimeTypes,
  isEphemeralAgentId,
  isBedrockDocumentOrTextType,
  isExplicitMimeConfig,
  codeInterpreterMimeTypes,
  isDocumentSupportedProvider,
  fileConfig as defaultFileConfig,
} from 'librechat-data-provider';
import type {
  TFile,
  DeleteFilesBody,
  DeleteFilesResponse,
  EndpointFileConfig,
  FileConfig,
  FileSources,
  RegexLike,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { ExtendedFile } from '~/common';

export { hydrateFileDeliveryMetadata, usesImagePreview } from '@librechat/chat';
export type { FileDeliveryMetadataMap } from '@librechat/chat';

export function hasIncompleteFiles(files: Map<string, ExtendedFile>): boolean {
  for (const file of files.values()) {
    if (file.progress < 1 && !isInlineablePastedText(file)) {
      return true;
    }
  }
  return false;
}

const FULL_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
};

const COMPACT_DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  month: 'numeric',
  day: 'numeric',
  year: '2-digit',
};

const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(locale: string | undefined, isSmallScreen: boolean): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${isSmallScreen ? '1' : '0'}`;
  const cached = dateFormatterCache.get(key);
  if (cached) {
    return cached;
  }

  const options = isSmallScreen ? COMPACT_DATE_OPTIONS : FULL_DATE_OPTIONS;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(locale, options);
  } catch {
    formatter = new Intl.DateTimeFormat(undefined, options);
  }

  if (dateFormatterCache.size >= 32) {
    dateFormatterCache.clear();
  }
  dateFormatterCache.set(key, formatter);
  return formatter;
}

/**
 * Format a date string to a localized human-readable format.
 * @example
 * formatDate('2020-01-01T12:00:00.000Z', false, 'de') // '1. Jan. 2020'
 */
export function formatDate(dateString: string, isSmallScreen = false, locale?: string): string {
  if (!dateString) {
    return '';
  }

  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  const resolvedLocale = locale || i18n.resolvedLanguage || i18n.language || undefined;
  return getDateFormatter(resolvedLocale, isSmallScreen).format(date);
}

/**
 * Matches every `[QueryKeys.files, 'recent', limit]` cache entry regardless of
 * the requested limit, so any writer that patches the plain `[QueryKeys.files]`
 * list can keep the composer palette's recent-files list in step with it.
 */
export const isRecentFilesQueryKey = (queryKey: readonly unknown[]): boolean =>
  queryKey[0] === QueryKeys.files && queryKey[1] === 'recent';

/**
 * The recent-files query is server-sorted and mounted with refetching off, so a
 * new file only reaches it when something invalidates it explicitly.
 */
export const invalidateRecentFiles = (queryClient: QueryClient): void => {
  queryClient.invalidateQueries({
    predicate: (query) =>
      isRecentFilesQueryKey(query.queryKey) ||
      query.queryKey[0] === QueryKeys.fileCatalog ||
      query.queryKey[0] === QueryKeys.filesPage,
  });
};

/** When to look again for a move to Trash that outlasts the request that started it. */
const PENDING_REFRESH_MS = [10_000, 60_000];

/**
 * After the server moved files to Trash on its own. The file list does not refetch on mount, so it
 * is refetched even while the Files panel is closed, and again later while the move is `pending`.
 */
export const refreshFileLists = (queryClient: QueryClient, pending = false): void => {
  queryClient.invalidateQueries({ queryKey: [QueryKeys.files], refetchType: 'all' });
  invalidateRecentFiles(queryClient);
  queryClient.invalidateQueries({ queryKey: [QueryKeys.trashedFiles], refetchType: 'all' });
  if (pending) {
    for (const delay of PENDING_REFRESH_MS) {
      setTimeout(() => refreshFileLists(queryClient), delay);
    }
  }
};

/**
 * Adds a file to the query cache
 */
export function addFileToCache(queryClient: QueryClient, newfile: TFile) {
  /* Ahead of the early returns below: the full list may not be cached at all
     while the palette's recent list is, and that list still has to learn about
     the new file. */
  invalidateRecentFiles(queryClient);
  const currentFiles = queryClient.getQueryData<TFile[]>([QueryKeys.files]);

  if (!currentFiles) {
    console.warn('No current files found in cache, skipped updating file query cache');
    return;
  }

  const fileIndex = currentFiles.findIndex((file) => file.file_id === newfile.file_id);

  if (fileIndex > -1) {
    console.warn('File already exists in cache, skipped updating file query cache');
    return;
  }

  queryClient.setQueryData<TFile[]>(
    [QueryKeys.files],
    [
      {
        ...newfile,
      },
      ...currentFiles,
    ],
  );
}

export function formatBytes(bytes: number, decimals = 2) {
  if (bytes === 0) {
    return 0;
  }
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm));
}

/** Formats bytes with unit suffix (differs from ~/utils/formatBytes which returns a raw number). */
export function formatFileSize(bytes: number): string {
  if (bytes >= 1048576) {
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

const { checkType } = defaultFileConfig;

/** Receives a validation failure as a translation key and its values; the caller localizes it. */
export type FileErrorReporter = (key: TranslationKeys, values?: TOptions) => void;

type FileSizeValidationParams = {
  fileList: File[];
  files: Map<string, ExtendedFile>;
  setError: FileErrorReporter;
  endpointFileConfig: EndpointFileConfig;
};

/** Identity used to detect a file already selected or attached: name, byte size, and MIME group. */
const getFileSignature = (
  name: string | undefined,
  size: number | undefined,
  type: string | undefined,
): string => `${name}-${size}-${type?.split('/')[0] ?? 'file'}`;

/** Normalizes the configured per-file cap: absent, zero, and negative all mean "no limit". */
const getFileSizeLimit = ({ fileSizeLimit }: EndpointFileConfig): number | null =>
  fileSizeLimit != null && fileSizeLimit > 0 ? fileSizeLimit : null;

/** The allowlist a file's MIME type is checked against: the endpoint's list, or the text/OCR/STT
 * routes when the upload targets the context tool resource. Falls back to `defaultFileConfig` when
 * the server config has not loaded yet, matching `getEndpointFileConfig`. */
const getMimeTypesToCheck = ({
  supportedMimeTypes,
  fileConfig,
  toolResource,
}: {
  supportedMimeTypes?: RegexLike[];
  fileConfig: FileConfig | null;
  toolResource?: string;
}): RegexLike[] | undefined => {
  if (toolResource === EToolResources.context) {
    const config = fileConfig ?? defaultFileConfig;
    return [
      ...(config.text?.supportedMimeTypes || []),
      ...(config.ocr?.supportedMimeTypes || []),
      ...(config.stt?.supportedMimeTypes || []),
    ];
  }
  return supportedMimeTypes;
};

export const validateFileSizes = ({
  files,
  fileList,
  setError,
  endpointFileConfig,
}: FileSizeValidationParams): boolean => {
  const { totalSizeLimit } = endpointFileConfig;
  const fileSizeLimit = getFileSizeLimit(endpointFileConfig);

  if (fileSizeLimit != null) {
    const oversized = fileList.filter((file) => file.size >= fileSizeLimit);
    if (oversized.length > 0) {
      setError('com_error_files_size_limit', {
        0: `${fileSizeLimit / megabyte}`,
        1: oversized.map((file) => file.name).join(', '),
      });
      return false;
    }
  }

  if (totalSizeLimit) {
    const currentTotalSize = Array.from(files.values()).reduce(
      (total, file) => total + file.size,
      0,
    );
    const incomingTotalSize = fileList.reduce((total, file) => total + file.size, 0);
    if (currentTotalSize + incomingTotalSize > totalSizeLimit) {
      setError('com_error_files_total_size_limit', { 0: `${totalSizeLimit / megabyte}` });
      return false;
    }
  }

  return true;
};

export const validateFileLimit = ({
  files,
  fileList,
  setError,
  endpointFileConfig,
}: FileSizeValidationParams): boolean => {
  const { fileLimit } = endpointFileConfig;
  if (fileLimit && fileList.length + files.size > fileLimit) {
    setError('com_error_files_limit', { count: fileLimit });
    return false;
  }
  return true;
};

export type UploadSkipReason = 'duplicate' | 'fileSize' | 'unsupportedType';

export type SkippedUpload = {
  /** Position in the `fileList` handed to `partitionUploads`, so callers can map back to their own parallel arrays */
  index: number;
  file: File;
  reason: UploadSkipReason;
};

export type UploadPartition = {
  keptIndices: number[];
  skipped: SkippedUpload[];
};

/**
 * Splits a selection into the files that may be uploaded and the ones that cannot, so a single
 * offender no longer rejects everything picked alongside it. Duplicates are matched against files
 * already attached and against earlier entries in the same selection. Unsupported types are a
 * per-file verdict too: they drop out here under the `unsupportedType` reason instead of failing
 * the whole batch in `validateFiles`. Only per-file rules belong here: `totalSizeLimit` is a
 * property of the batch as a whole, so callers still run `validateFileSizes` over whatever
 * survives.
 */
export const partitionUploads = ({
  files,
  fileList,
  endpointFileConfig,
  fileConfig = null,
  toolResource,
  skipSizeValidation = false,
}: {
  fileList: File[];
  files: Map<string, ExtendedFile>;
  endpointFileConfig: EndpointFileConfig;
  fileConfig?: FileConfig | null;
  toolResource?: string;
  skipSizeValidation?: boolean;
}): UploadPartition => {
  const fileSizeLimit = skipSizeValidation ? null : getFileSizeLimit(endpointFileConfig);
  const mimeTypesToCheck = getMimeTypesToCheck({
    supportedMimeTypes: endpointFileConfig.supportedMimeTypes,
    fileConfig,
    toolResource,
  });
  const keptIndices: number[] = [];
  const skipped: SkippedUpload[] = [];

  const signatures = new Set<string>();
  for (const existingFile of files.values()) {
    signatures.add(
      getFileSignature(
        existingFile.file?.name ?? existingFile.filename,
        existingFile.size,
        existingFile.type,
      ),
    );
  }

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const fileType = inferMimeType(file.name, file.type);
    if (!fileType || !checkType(fileType, mimeTypesToCheck)) {
      skipped.push({ index: i, file, reason: 'unsupportedType' });
      continue;
    }

    const signature = getFileSignature(file.name, file.size, fileType);
    if (signatures.has(signature)) {
      skipped.push({ index: i, file, reason: 'duplicate' });
      continue;
    }
    signatures.add(signature);

    if (fileSizeLimit != null && file.size >= fileSizeLimit) {
      skipped.push({ index: i, file, reason: 'fileSize' });
      continue;
    }

    keptIndices.push(i);
  }

  return { keptIndices, skipped };
};

type FileDuplicateValidationParams = {
  fileList: File[];
  files: Map<string, ExtendedFile>;
  setError: FileErrorReporter;
};

export const validateFileDuplicates = ({
  files,
  fileList,
  setError,
}: FileDuplicateValidationParams): boolean => {
  const combinedFilesInfo = [
    ...Array.from(files.values()).map((file) =>
      getFileSignature(file.file?.name ?? file.filename, file.size, file.type),
    ),
    ...fileList.map((file: File | undefined) =>
      getFileSignature(file?.name, file?.size, file?.type),
    ),
  ];

  const uniqueFilesSet = new Set(combinedFilesInfo);

  if (uniqueFilesSet.size !== combinedFilesInfo.length) {
    setError('com_error_files_dupe');
    return false;
  }

  return true;
};

export const validateFiles = ({
  files,
  fileList,
  setError,
  endpointFileConfig,
  toolResource,
  fileConfig,
  skipSizeValidation = false,
  skipBatchRules = false,
}: {
  fileList: File[];
  files: Map<string, ExtendedFile>;
  setError: FileErrorReporter;
  endpointFileConfig: EndpointFileConfig;
  toolResource?: string;
  fileConfig: FileConfig | null;
  /** Defer size checks to `partitionUploads` once processing has settled each file's final bytes */
  skipSizeValidation?: boolean;
  /** The caller partitions the selection itself, so the rules that would reject the batch as a
   * whole — the file count and duplicates — wait until it has dropped what it can */
  skipBatchRules?: boolean;
}) => {
  const { supportedMimeTypes, disabled } = endpointFileConfig;
  /** Block all uploads if the endpoint is explicitly disabled */
  if (disabled === true) {
    setError('com_ui_attach_error_disabled');
    return false;
  }
  const incomingTotalSize = fileList.reduce((total, file) => total + file.size, 0);
  if (incomingTotalSize === 0) {
    setError('com_error_files_empty');
    return false;
  }

  if (!skipBatchRules && !validateFileLimit({ files, fileList, setError, endpointFileConfig })) {
    return false;
  }

  /* Unified mode routes by MIME type but does not widen what may be uploaded: the
   * endpoint allowlist is the same ceiling the server enforces in `filterFile`, so
   * accepting extraction-capable types beyond it only turns a preflight message into
   * a failed request. */
  const mimeTypesToCheck = getMimeTypesToCheck({
    supportedMimeTypes,
    fileConfig,
    toolResource,
  });

  for (let i = 0; i < fileList.length; i++) {
    let originalFile = fileList[i];
    const fileType = inferMimeType(originalFile.name, originalFile.type);

    // Check if the file type is still empty after the extension check
    if (!fileType) {
      setError('com_error_files_type_unknown', { 0: originalFile.name });
      return false;
    }

    // Replace empty type with inferred type
    if (originalFile.type !== fileType) {
      const newFile = new File([originalFile], originalFile.name, { type: fileType });
      originalFile = newFile;
      fileList[i] = newFile;
    }

    if (!checkType(originalFile.type, mimeTypesToCheck)) {
      setError('com_error_files_unsupported_type', { 0: originalFile.type });
      return false;
    }
  }

  if (
    !skipSizeValidation &&
    !validateFileSizes({ files, fileList, setError, endpointFileConfig })
  ) {
    return false;
  }

  if (skipBatchRules) {
    return true;
  }

  return validateFileDuplicates({ files, fileList, setError });
};

export type UploadOptionContext = {
  provider?: string | null;
  endpoint?: string | null;
  endpointType?: string | null;
  useResponsesApi?: boolean;
  fileSearchEnabled: boolean;
  codeEnabled: boolean;
  contextEnabled: boolean;
  fileSearchAllowedByAgent: boolean;
  codeAllowedByAgent: boolean;
  fileConfig: FileConfig | null;
  endpointSupportedMimeTypes?: RegexLike[];
};

const isProviderAttachType = (type: string, ctx: UploadOptionContext): boolean => {
  let currentProvider = (ctx.provider || ctx.endpoint) ?? '';
  if (currentProvider.toLowerCase() === Providers.OPENROUTER) {
    currentProvider = Providers.OPENROUTER;
  }
  const isAzureWithResponsesApi =
    (currentProvider === EModelEndpoint.azureOpenAI ||
      ctx.endpointType === EModelEndpoint.azureOpenAI) &&
    ctx.useResponsesApi === true;

  if (
    isDocumentSupportedProvider(ctx.endpointType) ||
    isDocumentSupportedProvider(currentProvider) ||
    isAzureWithResponsesApi
  ) {
    /** Custom endpoints with an admin-configured allowlist honor it for direct attach (this is
     * how video/audio get opted in for an OpenAI-compatible gateway), matching the file picker
     * and the server-side encoders; an inherited default config is not treated as opened up. */
    if (
      ctx.endpointType === EModelEndpoint.custom &&
      isExplicitMimeConfig(ctx.endpointSupportedMimeTypes)
    ) {
      return checkType(type, ctx.endpointSupportedMimeTypes);
    }
    if (currentProvider === EModelEndpoint.google || currentProvider === Providers.OPENROUTER) {
      return (
        type.startsWith('image/') ||
        type.startsWith('video/') ||
        type.startsWith('audio/') ||
        type === 'application/pdf'
      );
    }
    if (currentProvider === Providers.BEDROCK || ctx.endpointType === EModelEndpoint.bedrock) {
      return type.startsWith('image/') || isBedrockDocumentOrTextType(type);
    }
    return type.startsWith('image/') || type === 'application/pdf';
  }
  return type.startsWith('image/');
};

const isContextType = (type: string, fileConfig: FileConfig | null): boolean =>
  checkType(type, [
    ...(fileConfig?.text?.supportedMimeTypes || []),
    ...(fileConfig?.ocr?.supportedMimeTypes || []),
    ...(fileConfig?.stt?.supportedMimeTypes || []),
  ]);

/**
 * Which tool destinations an upload may be routed to, before the files
 * themselves are considered.
 *
 * A saved agent's tool list is the authority: it can only receive uploads for
 * the tools it was built with. Everywhere else the destination is offered
 * whether or not the tool is currently switched on, because choosing it is what
 * switches it on.
 *
 * Shared by the `+` menu and the drag-and-drop router so a file has the same
 * destinations however it arrives.
 */
export interface UploadToolAllowances {
  fileSearchAllowedByAgent: boolean;
  codeAllowedByAgent: boolean;
}

export const getUploadToolAllowances = (
  agentId: string | null | undefined,
  tools: string[] | undefined,
): UploadToolAllowances => {
  const isSavedAgent = agentId != null && agentId !== '' && !isEphemeralAgentId(agentId);
  return {
    fileSearchAllowedByAgent: !isSavedAgent || (tools?.includes(Tools.file_search) ?? false),
    codeAllowedByAgent: !isSavedAgent || (tools?.includes(Tools.execute_code) ?? false),
  };
};

/**
 * Upload destinations a file set can be routed to, given the active endpoint and agent
 * capabilities. `undefined` is direct provider attachment; the rest are tool resources.
 * Each option requires every file to be valid for it, so the caller can decide between
 * auto-routing (one option), prompting (multiple), or rejecting (none).
 */
/**
 * Whether uploads route from the file itself rather than through the destination chooser.
 * Answering it needs a config the server actually returned: without one the built-in
 * defaults apply, and their absent `legacyFileUploadUX` reads as unified, which is the
 * wrong uploader on a legacy deployment. A failed or paused query is as unresolved as a
 * pending one, so the caller passes whether the fetch succeeded rather than whether it
 * has stopped.
 */
export const isUnifiedUploadMode = (
  endpointFileConfig: EndpointFileConfig | undefined,
  isConfigResolved: boolean,
): boolean => isConfigResolved && endpointFileConfig?.legacyFileUploadUX !== true;

export const getViableUploadOptions = (
  fileList: File[],
  ctx: UploadOptionContext,
): (EToolResources | undefined)[] => {
  if (fileList.length === 0) {
    return [];
  }
  const types = fileList.map((file) => inferMimeType(file.name, file.type));
  if (types.some((type) => !type)) {
    return [];
  }
  const every = (predicate: (type: string) => boolean) =>
    types.every((type) => predicate(type as string));

  const options: (EToolResources | undefined)[] = [];
  if (every((type) => isProviderAttachType(type, ctx))) {
    options.push(undefined);
  }
  if (
    ctx.fileSearchEnabled &&
    ctx.fileSearchAllowedByAgent &&
    every((type) => !type.startsWith('image/') && checkType(type, retrievalMimeTypes))
  ) {
    options.push(EToolResources.file_search);
  }
  if (
    ctx.codeEnabled &&
    ctx.codeAllowedByAgent &&
    every((type) => checkType(type, codeInterpreterMimeTypes))
  ) {
    options.push(EToolResources.execute_code);
  }
  if (ctx.contextEnabled && every((type) => isContextType(type, ctx.fileConfig))) {
    options.push(EToolResources.context);
  }
  return options;
};

/**
 * Character count past which a plain-text paste is attached as a file rather than inserted
 * into the composer. Roughly a screenful of prose, so ordinary pastes are untouched.
 */
export const PASTE_AS_FILE_MIN_LENGTH = 2500;

export const PASTED_TEXT_FILENAME = 'pasted-text.txt';

/** Paste provenance is genuinely per-tab: it decides which chips offer the paste affordances, and
 * `sessionStorage` is exactly that scope, surviving this tab's reloads without reaching another.
 * It has to survive a reload or an already-sent paste would be reclassified as unsent, because the
 * files draft it gets restored from does survive. */
const PASTED_TEXT_STORAGE_KEY = 'librechat-pasted-text-file-ids';

const readStoredPasteIds = (key: string): string[] => {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(key) ?? 'null') as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};

const persistPasteIds = (key: string, ids: Set<string>): void => {
  try {
    if (ids.size === 0) {
      sessionStorage.removeItem(key);
      return;
    }
    sessionStorage.setItem(key, JSON.stringify(Array.from(ids)));
  } catch {
    // The in-memory copy still drives this session.
  }
};

const pastedTextFileIds = new Set<string>(readStoredPasteIds(PASTED_TEXT_STORAGE_KEY));

/** Records that a file id belongs to a paste the composer generated, so its chip can offer the
 * paste affordances. Persisted per tab, so a reload does not strip those affordances off a chip
 * the autosaved draft restores. */
export const markPastedTextFile = (fileId: string): void => {
  pastedTextFileIds.add(fileId);
  persistPasteIds(PASTED_TEXT_STORAGE_KEY, pastedTextFileIds);
};

export const isPastedTextFileMarked = (fileId?: string | null): boolean =>
  fileId != null && pastedTextFileIds.has(fileId);

/** Submitted-use evidence, unlike paste provenance, has to be readable by every tab and outlive
 * any of them, so it lives in `localStorage` rather than this tab's session.
 *
 * The tab that deletes is rarely the tab that sent. A retained deletion is retried by whichever
 * tab is holding it, possibly long after being frozen and resumed, while the message referencing
 * the file was sent somewhere else entirely. Published tab presence used to be the only cross-tab
 * evidence and it ages out on a ten-minute window, so a retry resuming after that classified a
 * sent file as abandoned and deleted it out of its message.
 *
 * Deliberately not expired on a timer. The work this evidence has to outlast is a retained
 * deletion, and those carry no expiry of their own: any interval chosen here can be outlived by a
 * suspended tab still holding cleanup work, which is the same bug again with a longer fuse. The
 * ledger is bounded by count instead, evicting the oldest entries only when it would otherwise
 * grow without limit, since running out of origin quota would break draft writes for everyone. */
const SUBMITTED_PASTES_STORAGE_KEY = 'librechat-submitted-paste-file-ids';
const SUBMITTED_PASTE_LIMIT = 5000;

type SubmittedPastes = Record<string, number>;

let submittedPastesCache: { raw: string | null; ids: SubmittedPastes } | null = null;

/** Read through a raw-string cache: another tab's write changes the string, so this stays current
 * without re-parsing on every lookup, and lookups happen per file per cleanup pass. */
const readSubmittedPastes = (): SubmittedPastes => {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SUBMITTED_PASTES_STORAGE_KEY);
  } catch {
    return submittedPastesCache?.ids ?? {};
  }
  if (submittedPastesCache != null && submittedPastesCache.raw === raw) {
    return submittedPastesCache.ids;
  }
  const ids: SubmittedPastes = {};
  try {
    const parsed = JSON.parse(raw ?? 'null') as unknown;
    if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [id, seenAt] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof seenAt === 'number') {
          ids[id] = seenAt;
        }
      }
    }
  } catch {
    // An unreadable record protects nothing, which is the same as having none.
  }
  submittedPastesCache = { raw, ids };
  return ids;
};

/** Records that a paste left the composer on a message. Submitting empties the file map but the
 * draft keeps its provenance, and the run ending (including by Stop or an error) is not evidence
 * the paste is unsent: only this is. Without it, discarding afterwards would delete a file the
 * sent turn already references. */
export const markPasteSubmitted = (...fileIds: (string | null | undefined)[]): void => {
  let ids: SubmittedPastes | undefined;
  const submittedAt = Date.now();
  for (const fileId of fileIds) {
    if (fileId == null || fileId === '') {
      continue;
    }
    ids ??= { ...readSubmittedPastes() };
    ids[fileId] = submittedAt;
  }
  if (ids == null) {
    return;
  }
  if (Object.keys(ids).length > SUBMITTED_PASTE_LIMIT) {
    ids = Object.fromEntries(
      Object.entries(ids)
        .sort((a, b) => b[1] - a[1])
        .slice(0, SUBMITTED_PASTE_LIMIT),
    );
  }
  const raw = JSON.stringify(ids);
  try {
    localStorage.setItem(SUBMITTED_PASTES_STORAGE_KEY, raw);
    submittedPastesCache = { raw, ids };
  } catch {
    /** Keep protection in memory if storage fails. */
    submittedPastesCache = { raw: submittedPastesCache?.raw ?? null, ids };
  }
};

export const isPasteSubmitted = (fileId?: string | null): boolean =>
  fileId != null && fileId !== '' && readSubmittedPastes()[fileId] != null;

/** The agent and the use a file was uploaded for. Named in a deletion, they take the link of the
 * agent to the file away, also where the server may not delete the file itself. */
export type AgentUpload = Pick<DeleteFilesBody, 'agent_id' | 'tool_resource'>;

/** A file deletion whose request failed, kept with everything needed to retry it: the chip it
 * came from is already gone, so the payload cannot be rebuilt from the composer. */
export type PendingFileDeletion = {
  file_id: string;
  embedded: boolean;
  filepath: string;
  source: FileSources;
  agent?: AgentUpload;
};

/** One request for each agent, as a request names at most one. */
export const groupFileDeletions = (records: PendingFileDeletion[]): DeleteFilesBody[] => {
  const groups = new Map<string, DeleteFilesBody>();
  for (const { agent, ...file } of records) {
    const key = agent ? `${agent.agent_id} ${agent.tool_resource}` : '';
    const group = groups.get(key) ?? { files: [], ...agent };
    group.files.push(file);
    groups.set(key, group);
  }
  return [...groups.values()];
};

/** A resolved delete request is not proof the records are gone: the route answers 200 with
 * `failedFileIds` when a storage delete fails, so every caller that cleans up after itself has to
 * read the result rather than only catching a rejection. */
export const failedFileIdsFrom = (result: DeleteFilesResponse | void): string[] =>
  result != null && Array.isArray(result.failedFileIds) ? result.failedFileIds : [];

const RETAINED_DELETION_STORAGE_KEY = 'librechat-retained-file-deletions';
const RETAINED_RETRY_BASE_DELAY_MS = 5_000;
const RETAINED_RETRY_MAX_DELAY_MS = 60_000;

type RetainedFileDeletion = PendingFileDeletion & { attempts?: number };

const readStoredRetainedDeletions = (): RetainedFileDeletion[] => {
  try {
    const raw = sessionStorage.getItem(RETAINED_DELETION_STORAGE_KEY);
    if (raw == null || raw === '') {
      return [];
    }
    const parsed = JSON.parse(raw) as RetainedFileDeletion[] | null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/** Survives a reload: the chip these came from is gone, so once the tab forgets the payload the
 * upload on the server has no reference left at all. */
const retainedFileDeletions = new Map<string, RetainedFileDeletion>(
  readStoredRetainedDeletions().map((record) => [record.file_id, record]),
);
const retainedFileDeletionListeners = new Set<() => void>();

const persistRetainedFileDeletions = (): void => {
  if (retainedFileDeletions.size === 0) {
    retainedRetryDelayMs = RETAINED_RETRY_BASE_DELAY_MS;
  }
  try {
    if (retainedFileDeletions.size === 0) {
      sessionStorage.removeItem(RETAINED_DELETION_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(
      RETAINED_DELETION_STORAGE_KEY,
      JSON.stringify(Array.from(retainedFileDeletions.values())),
    );
  } catch {
    // The in-memory copy still drives this session's retries.
  }
};

const notifyRetainedFileDeletions = (): void => {
  retainedFileDeletionListeners.forEach((listener) => listener());
};

let retainedRetryTimer: ReturnType<typeof setTimeout> | null = null;
let retainedRetryDelayMs = RETAINED_RETRY_BASE_DELAY_MS;
let onlineRetryBound = false;

const bindOnlineRetainedRetry = (): void => {
  if (onlineRetryBound || typeof window === 'undefined') {
    return;
  }
  onlineRetryBound = true;
  window.addEventListener('online', () => {
    if (retainedFileDeletions.size > 0) {
      retainedRetryDelayMs = RETAINED_RETRY_BASE_DELAY_MS;
      notifyRetainedFileDeletions();
    }
  });
};

/** Wake unchanged queues after a failure, with backoff between automatic attempts. */
export const scheduleRetainedFileDeletionRetry = (pendingDiscard = false): void => {
  if (
    retainedRetryTimer != null ||
    (retainedFileDeletions.size === 0 && !pendingDiscard) ||
    !retentionOpen
  ) {
    return;
  }
  bindOnlineRetainedRetry();
  retainedRetryTimer = setTimeout(() => {
    retainedRetryTimer = null;
    retainedRetryDelayMs = Math.min(retainedRetryDelayMs * 2, RETAINED_RETRY_MAX_DELAY_MS);
    notifyRetainedFileDeletions();
  }, retainedRetryDelayMs);
};

let retainedPassInFlight = false;

/** The header, sidebar, mobile bar and shortcut hooks each mount the cleanup effect, and the
 * store they read is shared, so without a claim every one of them would issue the same DELETE and
 * toast about it. Only the instance that takes this runs the pass. */
export const beginRetainedDeletionPass = (): boolean => {
  if (retainedPassInFlight) {
    return false;
  }
  retainedPassInFlight = true;
  return true;
};

export const endRetainedDeletionPass = (): void => {
  retainedPassInFlight = false;
};

/** Whether this session may still record deletions. A DELETE that was already in flight when the
 * session ended settles after the queue was dropped, and its handler is the last reference to
 * that payload, so it writes the previous account's records straight back in. The latch is what
 * makes the clear stick: retention reopens only when a session is established again. */
let retentionOpen = true;

/** Drops the queue outright and refuses further records until the next sign-in. The payloads
 * belong to the account that uploaded them, so carrying them across a sign-out would retry
 * another user's credentials against files they do not own, failing the ownership check forever
 * instead of cleaning anything up. */
export const clearRetainedFileDeletions = (): void => {
  retentionOpen = false;
  retainedFileDeletions.clear();
  persistRetainedFileDeletions();
  retainedRetryDelayMs = RETAINED_RETRY_BASE_DELAY_MS;
  if (retainedRetryTimer != null) {
    clearTimeout(retainedRetryTimer);
    retainedRetryTimer = null;
  }
};

/** Reopens retention for a newly established session. Records already in the store are this
 * account's own, carried across a reload by `sessionStorage`, so the queue is left alone. */
export const openFileDeletionRetention = (): void => {
  retentionOpen = true;
};

export const retainFileDeletion = (record: PendingFileDeletion): void => {
  if (!retentionOpen || retainedFileDeletions.has(record.file_id)) {
    return;
  }
  retainedFileDeletions.set(record.file_id, record);
  persistRetainedFileDeletions();
  notifyRetainedFileDeletions();
};

export const clearRetainedFileDeletion = (fileId: string): void => {
  if (!retainedFileDeletions.delete(fileId)) {
    return;
  }
  persistRetainedFileDeletions();
};

/** Keep retry accounting private rather than sending it in the delete payload. */
export const takeRetainedFileDeletions = (): PendingFileDeletion[] =>
  Array.from(retainedFileDeletions.values(), ({ attempts: _attempts, ...record }) => record);

/** Persist before dispatch so a reload during the request cannot reset its budget. */
export const claimFileDeletionRetries = (
  records: PendingFileDeletion[],
  limit = defaultFileConfig.deletionRetryLimit,
): PendingFileDeletion[] => {
  if (!retentionOpen) {
    return [];
  }
  const batch: PendingFileDeletion[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.file_id)) {
      continue;
    }
    seen.add(record.file_id);
    const attempts = retainedFileDeletions.get(record.file_id)?.attempts ?? 0;
    if (attempts >= limit) {
      retainedFileDeletions.delete(record.file_id);
      continue;
    }
    retainedFileDeletions.set(record.file_id, { ...record, attempts: attempts + 1 });
    batch.push(record);
  }
  persistRetainedFileDeletions();
  return batch;
};

/** Successful and exhausted records leave the queue; only retryable failures remain. */
export const settleFileDeletionRetries = (
  records: Pick<PendingFileDeletion, 'file_id'>[],
  failedIds: Set<string>,
  limit = defaultFileConfig.deletionRetryLimit,
): void => {
  let changed = false;
  for (const record of records) {
    if (
      !failedIds.has(record.file_id) ||
      (retainedFileDeletions.get(record.file_id)?.attempts ?? 0) >= limit
    ) {
      changed = retainedFileDeletions.delete(record.file_id) || changed;
    }
  }
  if (changed) {
    persistRetainedFileDeletions();
  }
};

/** Move the legacy remount queue into the same bounded, ownership-checked retry path. */
export const migrateStoredFileDeletions = (): void => {
  try {
    const raw = localStorage.getItem(LocalStorageKeys.FILES_TO_DELETE);
    if (raw == null) {
      return;
    }
    const map = JSON.parse(raw) as Record<string, ExtendedFile> | null;
    for (const file of Object.values(map ?? {})) {
      if (
        file?.file_id &&
        file.filepath != null &&
        file.source &&
        !(file.embedded ?? false) &&
        file.temp_file_id
      ) {
        retainFileDeletion({
          file_id: file.file_id,
          filepath: file.filepath,
          source: file.source as FileSources,
          embedded: false,
        });
      }
    }
    localStorage.removeItem(LocalStorageKeys.FILES_TO_DELETE);
  } catch {
    // Unavailable storage cannot supply legacy cleanup work.
  }
};

/** Subscribe to a retained deletion being recorded so a retry effect can run without waiting
 * for an unrelated files-cache update. */
export const subscribeRetainedFileDeletions = (listener: () => void): (() => void) => {
  retainedFileDeletionListeners.add(listener);
  return () => {
    retainedFileDeletionListeners.delete(listener);
  };
};

const PENDING_DISCARD_STORAGE_KEY = 'librechat-pending-file-discards';

type PendingDiscardStore = Record<string, string[]>;

const readPendingDiscardStore = (): PendingDiscardStore => {
  try {
    const raw = sessionStorage.getItem(PENDING_DISCARD_STORAGE_KEY);
    if (raw == null || raw === '') {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as PendingDiscardStore)
      : {};
  } catch {
    return {};
  }
};

/** Draft uploads whose records were not yet resolvable when New Chat discarded them. Stored
 * per composer index so a reload or remount can still delete them once the files cache
 * exposes the record. */
export const loadPendingDiscardIds = (index = 0): string[] => {
  const stored = readPendingDiscardStore()[String(index)];
  return Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : [];
};

const pendingDiscardListeners = new Set<() => void>();

/** Several hooks mount this state against one session store, and an instance that unmounts takes
 * its snapshot with it. Without a notification the remaining ones keep stale lists and the work
 * it deferred is never picked up again. */
export const subscribePendingDiscardIds = (listener: () => void): (() => void) => {
  pendingDiscardListeners.add(listener);
  return () => {
    pendingDiscardListeners.delete(listener);
  };
};

export const storePendingDiscardIds = (index: number, ids: string[]): void => {
  try {
    const store = readPendingDiscardStore();
    if (ids.length === 0) {
      delete store[String(index)];
    } else {
      store[String(index)] = ids;
    }
    if (Object.keys(store).length === 0) {
      sessionStorage.removeItem(PENDING_DISCARD_STORAGE_KEY);
      pendingDiscardListeners.forEach((listener) => listener());
      return;
    }
    sessionStorage.setItem(PENDING_DISCARD_STORAGE_KEY, JSON.stringify(store));
    pendingDiscardListeners.forEach((listener) => listener());
  } catch {
    // Privacy-blocked storage cannot persist deferred discards across reloads.
  }
};

const CANCELED_AGENT_UPLOADS_KEY = 'librechat-canceled-agent-uploads';

const readCanceledAgentUploads = (): Record<string, AgentUpload> => {
  try {
    return JSON.parse(sessionStorage.getItem(CANCELED_AGENT_UPLOADS_KEY) ?? '{}') ?? {};
  } catch {
    return {};
  }
};

/** Kept beside the pending discard of the upload, whose record does not name the agent. */
export const storeCanceledAgentUpload = (fileId: string, agent: AgentUpload): void => {
  try {
    const uploads = { ...readCanceledAgentUploads(), [fileId]: agent };
    sessionStorage.setItem(CANCELED_AGENT_UPLOADS_KEY, JSON.stringify(uploads));
  } catch {
    // The discard itself cannot be stored then either.
  }
};

/** Returns the agent and forgets it, as the record to delete names it from then on. */
export const takeCanceledAgentUpload = (fileId: string): AgentUpload | undefined => {
  const { [fileId]: agent, ...rest } = readCanceledAgentUploads();
  if (agent) sessionStorage.setItem(CANCELED_AGENT_UPLOADS_KEY, JSON.stringify(rest));
  return agent;
};

export type PasteAsFileContext = {
  /** The user's `pasteLongTextAsFile` preference. */
  enabled: boolean;
  uploadsDisabled: boolean;
  /** Names already attached to the composer, used to keep successive pastes distinct. */
  attachedFilenames: Set<string>;
  /** The file config the destination check reads has not arrived yet. */
  configPending: boolean;
  getOptions: (files: File[]) => (EToolResources | undefined)[];
};

/**
 * Uploads are deduped on name + size + type, so a fixed name would collapse that key to size
 * alone for pastes and reject a second, different paste that merely matched the first one's
 * length. Numbering keeps every paste attachable while staying readable in the UI.
 */
export const nextPastedTextFilename = (taken: Set<string>): string => {
  let candidate = PASTED_TEXT_FILENAME;
  let suffix = 1;
  while (taken.has(candidate)) {
    suffix += 1;
    candidate = `pasted-text-${suffix}.txt`;
  }
  return candidate;
};

export type PastedTextAttachment = {
  file: File;
  toolResource?: EToolResources;
};

/**
 * Turns a long plain-text paste into a text attachment, keeping the composer readable while
 * preserving the exact paste in the generated file. Context attachments follow the same
 * configured token limits as other uploaded text files. Returns `null` whenever the paste
 * should stay inline, so the caller can leave the browser's native paste untouched.
 */
export const resolvePastedTextFile = (
  text: string,
  ctx: PasteAsFileContext,
): PastedTextAttachment | null => {
  if (!ctx.enabled || ctx.uploadsDisabled || text.length <= PASTE_AS_FILE_MIN_LENGTH) {
    return null;
  }

  const name = nextPastedTextFilename(ctx.attachedFilenames);
  const file = new File([text], name, { type: 'text/plain' });
  /** `context` is the only automatic destination because retrieval-based routes
   * can change what the model sees. Pasting text must never pop a destination picker.
   *
   * That check reads MIME lists that arrive with the file config, so declining while the config
   * is still in flight would quietly ignore the setting on a slow first load. Routing the paste
   * instead hands the decision to the upload, which waits for the same config and restores the
   * text inline if it turns out the destination is unavailable. */
  if (!ctx.configPending && !ctx.getOptions([file]).includes(EToolResources.context)) {
    return null;
  }

  return { file, toolResource: EToolResources.context };
};

export function sortPagesByRelevance(
  pages: number[],
  pageRelevance: Record<number, number>,
): number[] {
  if (!pageRelevance || Object.keys(pageRelevance).length === 0) {
    return pages;
  }
  return [...pages].sort((a, b) => (pageRelevance[b] || 0) - (pageRelevance[a] || 0));
}

/**
 * Collapses whitespace runs to underscores so export filenames come out
 * identical across all export formats: `export-from-json`'s default formatter
 * only replaces the first whitespace run, while direct downloads replace none.
 */
export function normalizeExportFilename(filename: string): string {
  return filename.replace(/\s+/g, '_');
}
