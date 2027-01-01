import React, { useCallback, useEffect, useRef, useMemo, useState } from 'react';
import { v4 } from 'uuid';
import debounce from 'lodash/debounce';
import { useToastContext } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { useRecoilValue, useSetRecoilState, useRecoilCallback } from 'recoil';
import {
  megabyte,
  QueryKeys,
  Constants,
  FileSources,
  inferMimeType,
  isSvgMimeType,
  EToolResources,
  mergeFileConfig,
  isEphemeralAgentId,
  isAgentToolResourceKey,
  resolveTurnLLMDeliveryPath,
  resolveFileTokenLimit,
  getEndpointFileConfig,
} from 'librechat-data-provider';
import type { TError, EModelEndpoint, EndpointFileConfig } from 'librechat-data-provider';
import type { TConversation, TurnDeliveryFile } from 'librechat-data-provider';
import type { AgentUpload, FileErrorReporter, SkippedUpload, UploadPartition } from '~/utils';
import type { ExtendedFile, FileSetter } from '~/common';
import type { FileSearchUploadContext } from './search';
import {
  validateFiles,
  cachePreview,
  partitionUploads,
  validateFileSizes,
  validateFileLimit,
  getCachedPreview,
  removePreviewEntry,
  retainFileDeletion,
  loadPendingDiscardIds,
  storePendingDiscardIds,
  storeCanceledAgentUpload,
  validateFileDuplicates,
} from '~/utils';
import {
  beginFileSearchUpload,
  captureFileSearchUpload,
  canRestoreFileSearchUpload,
  cancelFileSearchUpload,
  completeFileSearchUpload,
} from './search';
import { useGetFileConfig, useUploadFileMutation } from '~/data-provider';
import useAgentUploadTarget from '~/hooks/Agents/useAgentUploadTarget';
import { captureComposerDraft, removeDraftFile } from '~/utils/drafts';
import useLocalize, { TranslationKeys } from '~/hooks/useLocalize';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useDelayedUploadToast } from './useDelayedUploadToast';
import { useChatContext } from '~/Providers/ChatContext';
import { importWithRecovery } from '~/lib/assets/lazy';
import { ephemeralAgentByConvoId } from '~/store';
import useClientResize from './useClientResize';
import useUpdateFiles from './useUpdateFiles';

type UseFileHandling = {
  fileSetter?: FileSetter;
  fileFilter?: (file: File) => boolean;
  additionalMetadata?: Record<string, string | undefined>;
  /** Overrides `endpoint` for upload routing; also used as `endpointType` fallback when `endpointTypeOverride` is not set */
  endpointOverride?: EModelEndpoint | string;
  /** Overrides `endpointType` independently from `endpointOverride` */
  endpointTypeOverride?: EModelEndpoint | string;
};

export type FileHandlingState = {
  index?: number;
  files: Map<string, ExtendedFile>;
  setFiles: FileSetter;
  setFilesLoading?: React.Dispatch<React.SetStateAction<boolean>>;
  conversation?: TConversation | null;
  /** Whether Run Code is toggled on for an ephemeral conversation. */
  executeCode?: boolean;
};

type ProcessedUpload = {
  extendedFile: ExtendedFile;
  preview: string;
  recovery: UploadRecovery;
  resizeDetails?: {
    originalSize: number;
    newSize: number;
    compressionRatio: number;
  };
};

export type UploadLifecycleCallbacks = {
  /** Immutable operation intent, captured before queue/config/preparation/download waits. */
  fileSearch?: Readonly<{ context: FileSearchUploadContext; activate: () => void }>;
  /** Preassigned id so callers can persist recovery before the shared upload queue waits. */
  fileId?: string;
  /** Exact local paste, retained for preview and sending before upload completes. */
  pastedText?: string;
  /** An attachment being replaced remains in state until the replacement succeeds, but should not
   * count against this upload's file and total-size limits. */
  replacesFileId?: string;
  /** Read once the queue and config waits are over, immediately before the batch is written into
   * the shared file state. A `false` return abandons the batch so a delayed upload cannot land in
   * a composer the user has since navigated away from. */
  shouldCommit?: () => boolean;
  /** UI ownership remains independent of a replacement's pre-staging eligibility. */
  isCurrent?: () => boolean;
  /** An editor now owns recovery; a failed source must remain a local fallback. */
  onRecoveryTransferred?: () => void;
  onStart?: (fileId: string) => void;
  onSuccess?: (fileId: string) => void;
  onError?: (fileId: string) => void;
  onAbort?: (fileId: string) => void;
};

const UPLOAD_WARNING_KEYS: Readonly<Record<string, TranslationKeys>> = {
  com_ui_files_extraction_empty: 'com_ui_files_extraction_empty',
  com_ui_files_extraction_failed: 'com_ui_files_extraction_failed',
  com_ui_files_extraction_parser_limit: 'com_ui_files_extraction_parser_limit',
  com_ui_files_extraction_policy: 'com_ui_files_extraction_policy',
  com_ui_files_extraction_storage_limit: 'com_ui_files_extraction_storage_limit',
  com_ui_files_extraction_unavailable: 'com_ui_files_extraction_unavailable',
};

const noop = () => {};

const formatFileError = (filename: string | undefined, reason: string): string =>
  filename && !reason.includes(filename) ? `${filename}: ${reason}` : reason;

const safeDecodeFilename = (name: string): string => {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
};

type UploadRecovery = UploadLifecycleCallbacks & {
  status: 'staged' | 'uploading' | 'settled' | 'canceled';
  filename?: string;
  dispose?: () => void;
  dismissWarning?: () => void;
  body?: FormData;
  controller?: AbortController;
  composerIndex?: number;
  preserveOnError?: boolean;
  onFileSearchSuccess?: () => void;
  /** A chip from `holdFiles` whose file has not arrived yet. */
  held?: boolean;
};
const uploadErrorCallbacks = new Map<string, UploadRecovery>();
const canceledUploadBodies = new WeakSet<FormData>();
const uploadSignals = new WeakMap<FormData, AbortSignal>();

/** The agent an upload is linked to, which an attachment of a chat with an agent is not. */
const agentUploadOf = (body: FormData): AgentUpload | undefined => {
  const agent_id = body.get('agent_id');
  const tool_resource = body.get('tool_resource');
  if (typeof agent_id !== 'string' || body.has('message_file')) return undefined;
  if (!isAgentToolResourceKey(tool_resource)) return undefined;
  return { agent_id, tool_resource };
};

const dismissUploadWarning = (recovery: UploadRecovery): void => {
  recovery.dismissWarning?.();
  recovery.dismissWarning = undefined;
};

const takeUploadRecovery = (fileId: string, body?: FormData): UploadRecovery | undefined => {
  const callbacks = uploadErrorCallbacks.get(fileId);
  if (body && callbacks?.body !== body) {
    return undefined;
  }
  uploadErrorCallbacks.delete(fileId);
  if (callbacks) {
    callbacks.status = 'settled';
    dismissUploadWarning(callbacks);
  }
  return callbacks;
};

/** Retains the source as an inlineable fallback if its upload fails during an edit. */
export const retainPasteUpload = (fileIds: string[]): void => {
  for (const fileId of fileIds) {
    const recovery = uploadErrorCallbacks.get(fileId);
    if (recovery?.pastedText == null || recovery.preserveOnError) continue;
    recovery.preserveOnError = true;
    recovery.onRecoveryTransferred?.();
  }
};

const failUploadRecovery = (fileId: string, body?: FormData): UploadRecovery | undefined => {
  const recovery = uploadErrorCallbacks.get(fileId);
  if (body && recovery?.body !== body) return undefined;
  if (recovery?.preserveOnError && recovery.isCurrent?.() !== false) {
    recovery.status = 'settled';
    dismissUploadWarning(recovery);
    return undefined;
  }
  return takeUploadRecovery(fileId, body);
};

/** `canceled` says that the person gave the file up, so what the server still makes of it is
 * deleted. Without it only a generated paste is, which nothing but its composer refers to. */
export const clearUploadRecovery = (
  fileId: string,
  { retainFileSearch = false, canceled = false } = {},
) => {
  const recovery = uploadErrorCallbacks.get(fileId);
  const onAbort = recovery?.onAbort;
  if (retainFileSearch && recovery?.fileSearch && recovery.status !== 'canceled') {
    recovery.onStart = undefined;
    recovery.onSuccess = undefined;
    recovery.onError = undefined;
    recovery.onAbort = undefined;
  } else {
    uploadErrorCallbacks.delete(fileId);
    if (recovery) {
      recovery.status = 'canceled';
      if (recovery.body && (canceled || recovery.pastedText != null)) {
        canceledUploadBodies.add(recovery.body);
        const agent = agentUploadOf(recovery.body);
        if (agent) storeCanceledAgentUpload(fileId, agent);
        if (canceled) removeDraftFile(fileId);
        const index = recovery.composerIndex ?? 0;
        storePendingDiscardIds(index, [...new Set([...loadPendingDiscardIds(index), fileId])]);
      }
      recovery.controller?.abort();
      recovery.dispose?.();
    }
  }
  if (!retainFileSearch) {
    cancelFileSearchUpload(fileId);
  }
  onAbort?.(fileId);
};

export const cancelUploads = (fileIds: string[]): void => {
  for (const fileId of fileIds) clearUploadRecovery(fileId);
};

/** Aborts and drops every staged or in-flight upload on a session boundary without writing
 *  discard markers into shared browser storage. */
export const cancelAllUploads = (): void => {
  for (const [fileId, recovery] of [...uploadErrorCallbacks.entries()]) {
    uploadErrorCallbacks.delete(fileId);
    recovery.status = 'canceled';
    if (recovery.body) {
      canceledUploadBodies.add(recovery.body);
    }
    dismissUploadWarning(recovery);
    recovery.controller?.abort();
    recovery.dispose?.();
    cancelFileSearchUpload(fileId);
  }
};

export const hasInFlightUpload = (fileId: string, conversationId?: string): boolean => {
  const recovery = uploadErrorCallbacks.get(fileId);
  return (
    recovery != null &&
    (recovery.status === 'staged' || recovery.status === 'uploading') &&
    (conversationId == null ||
      (recovery.fileSearch?.context.conversationId === conversationId &&
        canRestoreFileSearchUpload(fileId, conversationId, recovery.fileSearch.context)))
  );
};

type UploadScope = {
  queue: Promise<void>;
  /** Accepted uploads that have not been observed in the shared file state yet */
  recent: Map<string, ExtendedFile>;
};

/**
 * Upload batches are validated against the file map they write to, so every hook instance
 * sharing a setter (attachment menu, paste routing, SharePoint) must share one queue.
 */
const uploadScopes = new WeakMap<FileSetter, UploadScope>();

const getUploadScope = (fileSetter: FileSetter): UploadScope => {
  const scope = uploadScopes.get(fileSetter);
  if (scope != null) {
    return scope;
  }

  const created: UploadScope = { queue: Promise.resolve(), recent: new Map() };
  uploadScopes.set(fileSetter, created);
  return created;
};

const mergeRecentUploads = (
  files: Map<string, ExtendedFile>,
  recent: Map<string, ExtendedFile>,
): Map<string, ExtendedFile> => {
  if (recent.size === 0) {
    return files;
  }

  const merged = new Map(files);
  for (const [file_id, extendedFile] of recent) {
    if (!merged.has(file_id)) {
      merged.set(file_id, extendedFile);
    }
  }
  return merged;
};

const useFileHandlingCore = (params: UseFileHandling | undefined, fileState: FileHandlingState) => {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const [errors, setErrors] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const startUploadWarning = useDelayedUploadToast();
  const { files, setFiles, conversation, index = 0 } = fileState;
  const owner = useMemo(
    () => ({ index, fileSetter: params?.fileSetter }),
    [index, params?.fileSetter],
  );
  const currentConversationRef = useRef(conversation?.conversationId ?? Constants.NEW_CONVO);
  currentConversationRef.current = conversation?.conversationId ?? Constants.NEW_CONVO;
  const ownerRef = useRef<typeof owner | null>(owner);
  ownerRef.current = owner;
  useEffect(() => {
    ownerRef.current = owner;
    return () => {
      ownerRef.current = null;
    };
  }, [owner]);
  const filesRef = useRef(files);
  filesRef.current = files;
  const fileSetter = params?.fileSetter ?? setFiles;
  const uploadScope = getUploadScope(fileSetter);
  /** Reservations are only observable when the rendered state is the state being written */
  const tracksReservations = fileSetter === setFiles;
  if (tracksReservations) {
    for (const file_id of uploadScope.recent.keys()) {
      if (files.has(file_id)) {
        uploadScope.recent.delete(file_id);
      }
    }
  }
  const composerRoute = window.location.pathname + window.location.search;
  useEffect(() => {
    if (!tracksReservations) return;
    for (const fileId of files.keys()) {
      const recovery = uploadErrorCallbacks.get(fileId);
      if (recovery?.isCurrent?.() === false) recovery.dispose?.();
    }
  }, [files, conversation?.conversationId, composerRoute, tracksReservations]);

  const setFilesLoading = fileState.setFilesLoading ?? noop;
  const setEphemeralAgent = useSetRecoilState(
    ephemeralAgentByConvoId(conversation?.conversationId ?? Constants.NEW_CONVO),
  );
  const activateFileSearch = useRecoilCallback(
    ({ set }) =>
      (conversationId: string) =>
        set(ephemeralAgentByConvoId(conversationId), (previous) => ({
          ...previous,
          [EToolResources.file_search]: true,
        })),
    [],
  );
  const { isTemporary } = useChatSettings();
  const pushError = (message: string) => setErrors((prevErrors) => [...prevErrors, message]);
  const pushWarning = (message: string) =>
    setWarnings((prevWarnings) => [...prevWarnings, message]);
  const setError: FileErrorReporter = (key, values) => pushError(localize(key, values));

  /** Names the files left out of a batch that is otherwise still uploading. Callers report a batch
   * rejected in full through the existing all-or-nothing errors instead. */
  const reportSkippedUploads = (
    skipped: SkippedUpload[],
    endpointFileConfig: EndpointFileConfig,
  ) => {
    if (skipped.length === 0) {
      return;
    }
    const duplicates: string[] = [];
    const oversized: string[] = [];
    const unsupported: string[] = [];
    for (const { file, reason } of skipped) {
      if (reason === 'duplicate') {
        duplicates.push(file.name);
        continue;
      }
      if (reason === 'unsupportedType') {
        unsupported.push(file.name);
        continue;
      }
      oversized.push(file.name);
    }
    if (duplicates.length > 0) {
      setError('com_error_files_skipped_dupe', { 0: duplicates.join(', ') });
    }
    if (oversized.length > 0) {
      setError('com_error_files_skipped_size', {
        0: `${(endpointFileConfig.fileSizeLimit ?? 0) / megabyte}`,
        1: oversized.join(', '),
      });
    }
    if (unsupported.length > 0) {
      setError('com_error_files_skipped_type', { 0: unsupported.join(', ') });
    }
  };
  const { addFile, replaceFile, updateFileById, deleteFileById } = useUpdateFiles(fileSetter);
  const { isConfigPending, waitForConfig, resizeImageIfNeeded } = useClientResize();

  const agent_id = params?.additionalMetadata?.agent_id ?? '';
  const isConversationUpload = !agent_id;
  const endpointOverride = params?.endpointOverride;
  const endpointTypeOverride = params?.endpointTypeOverride;
  const endpointType = useMemo(
    () => endpointTypeOverride ?? endpointOverride ?? conversation?.endpointType,
    [endpointTypeOverride, endpointOverride, conversation?.endpointType],
  );
  const endpoint = useMemo(
    () => endpointOverride ?? conversation?.endpoint ?? 'default',
    [endpointOverride, conversation?.endpoint],
  );
  const uploadTarget = useAgentUploadTarget(conversation);
  /** An agent's file policy lives under its provider, which is the entry the server
   *  validates against. An explicit override names its own endpoint and keeps it. */
  const agentProvider = endpointOverride != null ? undefined : uploadTarget.agentProvider;
  const agentEndpointType = endpointOverride != null ? undefined : uploadTarget.endpointType;
  const { useResponsesApi, pdfAsText } = uploadTarget;

  const { data: fileConfig = null } = useGetFileConfig({
    select: mergeFileConfig,
  });
  const fileConfigRef = useRef(fileConfig);
  fileConfigRef.current = fileConfig;

  const target = isEphemeralAgentId(conversation?.agent_id)
    ? conversation?.endpoint
    : agentProvider;
  const limit = resolveFileTokenLimit(conversation?.fileTokenLimit, fileConfig?.fileTokenLimit);
  const pdfRoute = useCallback(
    (file: TurnDeliveryFile) => {
      if (limit === 0) return;
      if (agent_id || file.metadata?.destinationChosen)
        return resolveTurnLLMDeliveryPath(undefined, file);
      if (!target || !fileConfig) return;
      // Only the server knows which tools will load. Leave tool-dependent fallback to the sent message.
      const endpointConfig = getEndpointFileConfig({ endpoint: target, fileConfig });
      const routing = { endpoint: target, fileConfig, endpointConfig, useResponsesApi, pdfAsText };
      return resolveTurnLLMDeliveryPath(routing, file);
    },
    [agent_id, target, fileConfig, limit, useResponsesApi, pdfAsText],
  );

  /** The reason a file was refused only helps if it can be read, so these stay until dismissed. */
  const displayToast = useCallback(() => {
    if (errors.length > 1) {
      const errorList = Array.from(new Set(errors))
        .map((e, i) => `${i > 0 ? '• ' : ''}${e}\n`)
        .join('');
      showToast({
        message: errorList,
        status: 'error',
        duration: Infinity,
      });
    } else if (errors.length === 1) {
      showToast({
        message: errors[0],
        status: 'error',
        duration: Infinity,
      });
    }

    setErrors([]);
  }, [errors, showToast]);

  const debouncedDisplayToast = useMemo(() => debounce(displayToast, 250), [displayToast]);

  const displayWarnings = useCallback(() => {
    const unique = Array.from(new Set(warnings));
    if (unique.length > 1) {
      const warningList = unique.map((w, i) => `${i > 0 ? '• ' : ''}${w}\n`).join('');
      showToast({
        message: warningList,
        status: 'warning',
        duration: Infinity,
      });
    } else if (unique.length === 1) {
      showToast({
        message: unique[0],
        status: 'warning',
        duration: Infinity,
      });
    }

    setWarnings([]);
  }, [warnings, showToast]);

  const debouncedDisplayWarnings = useMemo(() => debounce(displayWarnings, 250), [displayWarnings]);

  useEffect(() => {
    if (errors.length > 0) {
      debouncedDisplayToast();
    }

    return () => debouncedDisplayToast.cancel();
  }, [errors, debouncedDisplayToast]);

  useEffect(() => {
    if (warnings.length > 0) {
      debouncedDisplayWarnings();
    }

    return () => debouncedDisplayWarnings.cancel();
  }, [warnings, debouncedDisplayWarnings]);

  const uploadFile = useUploadFileMutation(
    {
      onSuccess: (data, body) => {
        /** Every client-side handle for this upload — the file map key, the delayed
         * toast timer, the recovery callbacks — is the id the request was sent with.
         * `temp_file_id` is the server's echo of it, so trusting the echo turns any
         * mismatch into a completion update applied to a key that does not exist:
         * the attachment stays below `progress: 1` and the send button never
         * re-enables. Reconcile against the id we own. */
        const fileId = (body.get('file_id') as string | null) ?? data.temp_file_id;
        const recovery = takeUploadRecovery(fileId, body);
        if (!recovery) {
          if (canceledUploadBodies.has(body)) {
            canceledUploadBodies.delete(body);
            retainFileDeletion({
              file_id: data.file_id,
              filepath: data.filepath,
              embedded: data.embedded ?? false,
              source: data.source ?? FileSources.local,
              agent: agentUploadOf(body),
            });
          }
          return;
        }
        recovery.onFileSearchSuccess?.();
        recovery?.onSuccess?.(fileId);
        const gaps = data.pdfGaps;
        if (
          gaps &&
          gaps.missing > gaps.total / 2 &&
          recovery.isCurrent?.() !== false &&
          pdfRoute(data) === 'text'
        ) {
          pushWarning(
            localize('com_ui_pdf_most_pages', { 0: data.filename, 1: gaps.missing, 2: gaps.total }),
          );
        }
        if (agent_id) {
          queryClient.refetchQueries([QueryKeys.agent, agent_id]);
          return;
        }
        if (recovery.isCurrent?.() === false) {
          recovery.dispose?.();
          return;
        }
        const cachedBlob = getCachedPreview(fileId);
        if (cachedBlob && data.file_id !== fileId) {
          cachePreview(data.file_id, cachedBlob);
          removePreviewEntry(fileId);
        }
        updateFileById(
          fileId,
          {
            progress: 1,
            file_id: data.file_id,
            temp_file_id: fileId,
            filepath: data.filepath,
            type: data.type,
            height: data.height,
            width: data.width,
            filename: data.filename,
            source: data.source,
            embedded: data.embedded,
            llmDeliveryPath: data.llmDeliveryPath,
            pdfGaps: data.pdfGaps,
            metadata: data.metadata,
            text: data.text,
          },
          false,
          recovery.isCurrent,
        );
        if (data.warning) {
          const uploadedFile = body.get('file');
          const filename =
            data.filename || (uploadedFile instanceof File ? uploadedFile.name : '') || 'File';
          const warningKey = UPLOAD_WARNING_KEYS[data.warning];
          pushWarning(warningKey ? localize(warningKey, { 0: filename }) : data.warning);
        }
      },
      onError: (_error, body) => {
        const error = _error as TError | undefined;
        const file_id = body.get('file_id') as string;
        const uploadLifecycle = failUploadRecovery(file_id, body);
        if (!uploadLifecycle) {
          return;
        }
        console.log('upload error', error);
        uploadLifecycle.dispose?.();
        cancelFileSearchUpload(file_id);
        const tool_resource = body.get('tool_resource');
        if (
          tool_resource === EToolResources.execute_code &&
          uploadLifecycle.isCurrent?.() !== false
        ) {
          setEphemeralAgent((prev) => ({
            ...prev,
            [EToolResources.execute_code]: false,
          }));
        }
        const serverMessage = error?.response?.data?.message;
        const messageParams = error?.response?.data?.messageParams;
        const uploadedFile = body.get('file');
        const filename =
          uploadLifecycle.filename ??
          (uploadedFile instanceof File ? safeDecodeFilename(uploadedFile.name) : undefined);
        if (error?.code === 'ERR_CANCELED') {
          setError('com_error_files_upload_canceled');
        } else if (serverMessage) {
          /** The server sends either a translation key or its own plain-text message */
          const reason =
            (messageParams
              ? localize(serverMessage as TranslationKeys, messageParams)
              : localize(serverMessage as TranslationKeys)) || serverMessage;
          pushError(formatFileError(filename, reason));
        } else {
          pushError(formatFileError(filename, localize('com_error_files_upload')));
        }
        uploadLifecycle?.onError?.(file_id);
      },
    },
    (body) => uploadSignals.get(body),
  );

  const captureUploadLifecycle = (
    toolResource?: string,
    lifecycle?: UploadLifecycleCallbacks,
  ): UploadLifecycleCallbacks | undefined => {
    const ownsDraft = captureComposerDraft(
      index,
      conversation?.conversationId ?? Constants.NEW_CONVO,
    );
    if (isConversationUpload) {
      const originId = conversation?.conversationId ?? Constants.NEW_CONVO;
      const shouldCommit = lifecycle?.shouldCommit;
      const previousOwner = lifecycle?.isCurrent;
      const usesComposerOwner = ownsDraft.registered && params?.fileSetter == null;
      const isCurrent = () =>
        (usesComposerOwner || ownerRef.current === owner) &&
        ownsDraft() &&
        (usesComposerOwner ||
          currentConversationRef.current === originId ||
          currentConversationRef.current === ownsDraft.conversationId()) &&
        previousOwner?.() !== false;
      lifecycle = {
        ...lifecycle,
        isCurrent,
        shouldCommit: () => isCurrent() && shouldCommit?.() !== false,
      };
    }
    if (
      lifecycle?.fileSearch ||
      !isConversationUpload ||
      toolResource !== EToolResources.file_search ||
      !isEphemeralAgentId(conversation?.agent_id)
    ) {
      return lifecycle;
    }
    return {
      ...lifecycle,
      fileSearch: {
        context: captureFileSearchUpload(
          conversation?.conversationId ?? Constants.NEW_CONVO,
          ownsDraft,
        ),
        activate: () => activateFileSearch(ownsDraft.conversationId()),
      },
    };
  };

  const canStageUpload = (fileId: string, recovery: UploadRecovery): boolean => {
    if (recovery.status !== 'staged') return false;
    if (recovery.shouldCommit?.() !== false) return true;
    if (uploadErrorCallbacks.get(fileId) === recovery) clearUploadRecovery(fileId);
    return false;
  };

  const uploadWithRecovery = (
    formData: FormData,
    extendedFile: ExtendedFile,
    uploadLifecycle: UploadRecovery,
  ) => {
    const { file_id, file, pastedText, size } = extendedFile;
    /* Capture the originating conversation's setter, not the mutation observer's
     * current conversation. Removal clears this callback before any late success. */
    if (!canStageUpload(file_id, uploadLifecycle)) {
      return;
    }
    const callbacks = uploadLifecycle;
    callbacks.status = 'uploading';
    callbacks.body = formData;
    callbacks.controller = new AbortController();
    uploadSignals.set(formData, callbacks.controller.signal);
    const operation = uploadLifecycle?.fileSearch;
    if (operation && formData.get('tool_resource') === EToolResources.file_search) {
      const intent = beginFileSearchUpload(file_id, operation.context);
      callbacks.onFileSearchSuccess = () => {
        if (
          completeFileSearchUpload(
            file_id,
            operation.context.conversationId,
            intent.persisted ? undefined : intent.choiceRevision,
          )
        ) {
          operation.activate();
        }
      };
    }
    uploadErrorCallbacks.set(file_id, callbacks);
    callbacks.onStart?.(file_id);
    if (callbacks.shouldCommit?.() === false) {
      clearUploadRecovery(file_id);
      return;
    }
    if (callbacks.status === 'uploading') {
      if (pastedText == null) {
        callbacks.dismissWarning = startUploadWarning(file?.name ?? 'File', size);
      }
      uploadFile.mutate(formData);
    }
  };

  const startUpload = async (extendedFile: ExtendedFile, uploadLifecycle: UploadRecovery) => {
    if (!canStageUpload(extendedFile.file_id, uploadLifecycle)) {
      return;
    }
    const filename = extendedFile.file?.name ?? 'File';

    const formData = new FormData();
    formData.append('endpoint', endpoint);
    formData.append('endpointType', endpointType ?? '');
    /* Azure carries native documents only through the Responses API, so routing needs to
     * know which one this conversation uses. A saved agent holds the setting on its own
     * record when the conversation does not carry one, which is the same fallback the
     * attach menu and the drop handler resolve. */
    if (useResponsesApi === true) {
      formData.append('useResponsesApi', 'true');
    }
    formData.append('file', extendedFile.file as File, encodeURIComponent(filename));
    formData.append('file_id', extendedFile.file_id);
    if (
      isConversationUpload &&
      conversation?.conversationId &&
      conversation.conversationId !== Constants.NEW_CONVO
    ) {
      formData.append('conversationId', conversation.conversationId);
    }
    if (isTemporary && isConversationUpload) {
      formData.append('isTemporary', 'true');
    }

    const width = extendedFile.width ?? 0;
    const height = extendedFile.height ?? 0;
    if (width) {
      formData.append('width', width.toString());
    }
    if (height) {
      formData.append('height', height.toString());
    }

    const metadata = params?.additionalMetadata ?? {};
    if (params?.additionalMetadata) {
      for (const [key, value = ''] of Object.entries(metadata)) {
        if (value) {
          formData.append(key, value);
        }
      }
    }

    if (!agent_id) {
      formData.append('message_file', 'true');
    }
    if (extendedFile.tool_resource != null) {
      formData.append('tool_resource', extendedFile.tool_resource);
    }
    if (conversation?.agent_id != null && formData.get('agent_id') == null) {
      formData.append('agent_id', conversation.agent_id);
    }
    const targetAgentId = agent_id || conversation?.agent_id;
    const isSavedAgent =
      targetAgentId != null && targetAgentId !== '' && !isEphemeralAgentId(targetAgentId);
    if (
      isConversationUpload &&
      !isSavedAgent &&
      extendedFile.tool_resource == null &&
      fileState.executeCode === true
    ) {
      formData.append('execute_code', 'true');
    }
    uploadWithRecovery(formData, extendedFile, uploadLifecycle);
  };

  const loadImage = (
    extendedFile: ExtendedFile,
    preview: string,
    uploadLifecycle: UploadRecovery,
  ) => {
    const img = new Image();
    img.onload = async () => {
      if (!canStageUpload(extendedFile.file_id, uploadLifecycle)) {
        return;
      }
      const measuredFile: ExtendedFile = {
        ...extendedFile,
        width: img.width,
        height: img.height,
        progress: 0.6,
      };
      replaceFile(measuredFile, uploadLifecycle.isCurrent);

      await startUpload(measuredFile, uploadLifecycle);
    };
    /** The upload only starts once the browser has decoded the image, so a decode
     * it refuses (unsupported codec, truncated bytes, a revoked object URL) would
     * otherwise strand the attachment below `progress: 1` — which reads as "still
     * uploading" and keeps the composer's send button disabled for the rest of the
     * session, with nothing to click and no error to explain it. Drop the file and
     * say so instead. */
    img.onerror = () => {
      if (!canStageUpload(extendedFile.file_id, uploadLifecycle)) {
        return;
      }
      const recovery = takeUploadRecovery(extendedFile.file_id);
      recovery?.dispose?.();
      recovery?.onError?.(extendedFile.file_id);
      const filename = extendedFile.filename ?? extendedFile.file?.name;
      pushError(formatFileError(filename, localize('com_error_files_invalid_image')));
    };
    img.src = preview;
  };

  /** Resolves to whether the files passed validation and were accepted for upload. */
  const processFiles = async (
    originalFileList: File[],
    _toolResource?: string,
    uploadLifecycle?: UploadLifecycleCallbacks,
    assignedRecovery?: UploadRecovery,
  ): Promise<boolean> => {
    const fileList =
      assignedRecovery?.status === 'canceled' ? originalFileList.slice(1) : originalFileList;
    if (assignedRecovery?.status === 'canceled' && fileList.length === 0) {
      setFilesLoading(false);
      return false;
    }

    const existingFiles = tracksReservations
      ? mergeRecentUploads(filesRef.current, uploadScope.recent)
      : filesRef.current;
    const currentFileConfig = fileConfigRef.current;
    const endpointFileConfig = getEndpointFileConfig({
      endpoint: agentProvider ?? endpoint,
      fileConfig: currentFileConfig,
      endpointType: agentProvider != null ? agentEndpointType : endpointType,
    });
    /** The source remains visible until success, so exclude only its matching entry from this
     * upload's validation tallies. All other callers validate against the complete file map. */
    const filesForValidation = (() => {
      const replacesFileId = uploadLifecycle?.replacesFileId;
      /** A staged paste or a held chip (`holdFiles`) already shows this file under its id. */
      const stagedId = uploadLifecycle?.fileId;
      /** Chips whose files are still on the way may yet be refused, so they take no share of the
       * count or size limits until their own file arrives and is checked. */
      const heldIds = Array.from(existingFiles.keys()).filter(
        (key) => uploadErrorCallbacks.get(key)?.held === true,
      );
      if (!replacesFileId && !stagedId && heldIds.length === 0) {
        return existingFiles;
      }
      const withoutSource = new Map(existingFiles);
      if (stagedId) withoutSource.delete(stagedId);
      for (const key of heldIds) withoutSource.delete(key);
      if (!replacesFileId) return withoutSource;
      for (const [key, existingFile] of existingFiles) {
        if (
          key === replacesFileId ||
          existingFile.file_id === replacesFileId ||
          existingFile.temp_file_id === replacesFileId
        ) {
          withoutSource.delete(key);
          break;
        }
      }
      return withoutSource;
    })();

    /** Drop duplicates and unsupported types one by one rather than rejecting everything picked
     * alongside them, and hand the survivors to `validateFiles`. Sizes wait for the partition
     * below, once processing has settled each file's final bytes, which is also where the file
     * count is finally applied: a file still headed for the discard pile must not spend a
     * `fileLimit` slot. */
    const selection = partitionUploads({
      files: filesForValidation,
      fileList,
      endpointFileConfig,
      fileConfig: currentFileConfig,
      toolResource: _toolResource,
      skipSizeValidation: true,
    });
    /** Nothing survived, so the whole selection is rejected and the untouched list reports it
     * through the usual checks in their usual order. */
    const acceptedFileList =
      selection.keptIndices.length > 0
        ? selection.keptIndices.map((index) => fileList[index])
        : fileList;

    /* Validate files */
    let filesAreValid: boolean;
    try {
      filesAreValid = validateFiles({
        files: filesForValidation,
        fileList: acceptedFileList,
        setError,
        fileConfig: currentFileConfig,
        endpointFileConfig,
        toolResource: _toolResource,
        skipSizeValidation: true,
        skipBatchRules: selection.keptIndices.length > 0,
      });
    } catch (error) {
      console.error('file validation error', error);
      setError('com_error_files_validation');
      setFilesLoading(false);
      return false;
    }
    if (!filesAreValid) {
      setFilesLoading(false);
      return false;
    }

    const includesAssignedFile =
      assignedRecovery?.status === 'staged' &&
      (selection.keptIndices.length === 0 || selection.keptIndices[0] === 0);
    if (assignedRecovery && !includesAssignedFile) {
      if (uploadErrorCallbacks.get(uploadLifecycle?.fileId ?? '') === assignedRecovery) {
        failUploadRecovery(uploadLifecycle?.fileId ?? '');
      }
    }

    /* Process files */
    const processedUploads: ProcessedUpload[] = [];
    for (const [fileIndex, originalFile] of acceptedFileList.entries()) {
      if (uploadLifecycle?.shouldCommit?.() === false) break;
      const usesAssignedId = fileIndex === 0 && includesAssignedFile;
      const file_id = usesAssignedId && uploadLifecycle?.fileId ? uploadLifecycle.fileId : v4();
      const recovery: UploadRecovery =
        usesAssignedId && assignedRecovery
          ? assignedRecovery
          : { ...uploadLifecycle, status: 'staged', composerIndex: index };
      recovery.filename = originalFile.name;
      uploadErrorCallbacks.set(file_id, recovery);
      let currentPreview: string | undefined;
      let ownedFile = originalFile;
      recovery.dispose = () => {
        recovery.dispose = undefined;
        const ownsEntry = (currentFiles: Map<string, ExtendedFile>) => {
          const owner = uploadErrorCallbacks.get(file_id);
          const entry = currentFiles.get(file_id);
          return (
            (owner == null || owner === recovery) &&
            entry != null &&
            entry.progress < 1 &&
            (entry.file === originalFile || entry.file === ownedFile)
          );
        };
        const owner = uploadErrorCallbacks.get(file_id);
        if (owner == null || owner === recovery) {
          deleteFileById(file_id, ownsEntry);
          removePreviewEntry(file_id);
          uploadScope.recent.delete(file_id);
          if (ownsEntry(filesRef.current)) {
            const remaining = new Map(filesRef.current);
            remaining.delete(file_id);
            filesRef.current = remaining;
          }
        }
        dismissUploadWarning(recovery);
        if (currentPreview) URL.revokeObjectURL(currentPreview);
      };
      try {
        // Create initial preview with original file
        const initialPreview = URL.createObjectURL(originalFile);
        currentPreview = initialPreview;
        cachePreview(file_id, initialPreview);

        // Create initial ExtendedFile to show immediately
        const initialExtendedFile: ExtendedFile = {
          file_id,
          file: originalFile,
          filename: originalFile.name,
          pastedText: recovery.pastedText,
          replacesFileId: recovery.replacesFileId,
          type: originalFile.type,
          preview: initialPreview,
          progress: 0.1, // Show as processing
          size: originalFile.size,
        };

        if (_toolResource != null && _toolResource !== '') {
          initialExtendedFile.tool_resource = _toolResource;
        }

        // Add file immediately to show in UI
        addFile(
          initialExtendedFile,
          () => recovery.status !== 'canceled' && recovery.isCurrent?.() !== false,
        );

        const originalFileName = originalFile.name.toLowerCase();

        // Check if HEIC conversion is needed and show toast
        const isHEIC =
          originalFile.type === 'image/heic' ||
          originalFile.type === 'image/heif' ||
          /\.(heic|heif)$/.test(originalFileName);

        if (isHEIC) {
          showToast({
            message: localize('com_info_heic_converting'),
            status: 'info',
            duration: 3000,
          });
        }

        const heicProcessedFile = isHEIC
          ? await importWithRecovery(() => import('~/utils/heicConverter')).then(
              ({ processFileForUpload }) =>
                processFileForUpload(originalFile, 0.9, (conversionProgress) => {
                  if (!canStageUpload(file_id, recovery)) return;
                  const adjustedProgress = 0.1 + conversionProgress * 0.4;
                  replaceFile(
                    {
                      ...initialExtendedFile,
                      progress: adjustedProgress,
                    },
                    recovery.isCurrent,
                  );
                }),
            )
          : originalFile;

        if (!canStageUpload(file_id, recovery)) continue;
        let finalProcessedFile = heicProcessedFile;
        let resizeDetails: ProcessedUpload['resizeDetails'];

        // Apply client-side resizing if available and appropriate
        if (heicProcessedFile.type.startsWith('image/')) {
          try {
            const resizeResult = await resizeImageIfNeeded(heicProcessedFile);
            finalProcessedFile = resizeResult.file;

            if (resizeResult.resized && resizeResult.result) {
              const { originalSize, newSize, compressionRatio } = resizeResult.result;
              resizeDetails = { originalSize, newSize, compressionRatio };
            }
          } catch (resizeError) {
            if (!canStageUpload(file_id, recovery)) continue;
            console.warn('Image resize failed, using original:', resizeError);
            // Continue with HEIC processed file if resizing fails
          }
        }

        if (!canStageUpload(file_id, recovery)) continue;
        // If file was processed (HEIC converted or resized), update with new file and preview
        if (finalProcessedFile !== originalFile) {
          URL.revokeObjectURL(initialPreview); // Clean up original preview
          const newPreview = URL.createObjectURL(finalProcessedFile);
          currentPreview = newPreview;
          cachePreview(file_id, newPreview);

          ownedFile = finalProcessedFile;
          const updatedExtendedFile: ExtendedFile = {
            ...initialExtendedFile,
            file: finalProcessedFile,
            type: finalProcessedFile.type,
            preview: newPreview,
            progress: 0.5, // Processing complete, ready for upload
            size: finalProcessedFile.size,
          };

          replaceFile(updatedExtendedFile, recovery.isCurrent);
          processedUploads.push({
            extendedFile: updatedExtendedFile,
            recovery,
            preview: newPreview,
            resizeDetails,
          });
        } else {
          // Update progress to show ready for upload
          const readyExtendedFile = {
            ...initialExtendedFile,
            progress: 0.2,
          };
          replaceFile(readyExtendedFile, recovery.isCurrent);
          processedUploads.push({
            extendedFile: readyExtendedFile,
            recovery,
            preview: initialPreview,
            resizeDetails,
          });
        }
      } catch (error) {
        if (recovery.status === 'canceled') continue;
        failUploadRecovery(file_id)?.dispose?.();
        console.log('file handling error', error);
        const reason =
          error instanceof Error && error.message.includes('HEIC')
            ? localize('com_error_heic_conversion')
            : localize('com_error_files_process');
        pushError(formatFileError(originalFile.name, reason));
      }
    }

    const discardProcessedUpload = ({ extendedFile, recovery }: ProcessedUpload) => {
      if (uploadErrorCallbacks.get(extendedFile.file_id) === recovery) {
        failUploadRecovery(extendedFile.file_id)?.dispose?.();
        return;
      }
      recovery.dispose?.();
    };

    const discardProcessedUploads = () => {
      for (const upload of processedUploads) {
        discardProcessedUpload(upload);
      }
    };

    const eligibleUploads = processedUploads.filter(({ extendedFile, recovery }) =>
      canStageUpload(extendedFile.file_id, recovery),
    );
    const processedFileList = eligibleUploads.map(({ extendedFile }) => extendedFile.file as File);

    let batch: UploadPartition;
    let acceptedUploads: ProcessedUpload[];
    try {
      batch = partitionUploads({
        files: filesForValidation,
        fileList: processedFileList,
        endpointFileConfig,
        fileConfig: currentFileConfig,
        toolResource: _toolResource,
      });
      acceptedUploads = batch.keptIndices.map((index) => eligibleUploads[index]);
      const acceptedFiles = acceptedUploads.map(({ extendedFile }) => extendedFile.file as File);
      /** `fileLimit` and `totalSizeLimit` describe the batch rather than any one file, so both are
       * applied to whatever survived the per-file partition above. */
      const batchIsValid =
        acceptedUploads.length > 0 &&
        validateFileLimit({
          files: filesForValidation,
          fileList: acceptedFiles,
          setError,
          endpointFileConfig,
        }) &&
        validateFileSizes({
          files: filesForValidation,
          fileList: acceptedFiles,
          setError,
          endpointFileConfig,
        });
      if (!batchIsValid) {
        /** Nothing is left to upload, so this is the pre-existing all-or-nothing rejection and it
         * keeps reporting itself that way instead of as per-file skip notices. */
        if (acceptedUploads.length === 0 && processedFileList.length > 0) {
          const noDuplicates = validateFileDuplicates({
            files: filesForValidation,
            fileList: processedFileList,
            setError,
          });
          if (noDuplicates) {
            const sizesValid = validateFileSizes({
              files: filesForValidation,
              fileList: processedFileList,
              setError,
              endpointFileConfig,
            });
            if (sizesValid) {
              const unsupported = batch.skipped.find(({ reason }) => reason === 'unsupportedType');
              if (unsupported) {
                const fileType = inferMimeType(unsupported.file.name, unsupported.file.type);
                if (fileType) {
                  setError('com_error_files_unsupported_type', { 0: fileType });
                } else {
                  setError('com_error_files_type_unknown', { 0: unsupported.file.name });
                }
              }
            }
          }
        }
        discardProcessedUploads();
        setFilesLoading(false);
        return false;
      }
    } catch (error) {
      console.error('file validation error', error);
      setError('com_error_files_validation');
      discardProcessedUploads();
      setFilesLoading(false);
      return false;
    }

    for (const { index } of batch.skipped) {
      discardProcessedUpload(eligibleUploads[index]);
    }
    /** Held until the batch is known to be uploading: a selection that is rejected in full reports
     * itself through the batch-level errors alone, never alongside a partial-success notice. */
    reportSkippedUploads([...selection.skipped, ...batch.skipped], endpointFileConfig);

    const filesWithProcessedUploads = new Map(existingFiles);
    for (const { extendedFile } of acceptedUploads) {
      filesWithProcessedUploads.set(extendedFile.file_id, extendedFile);
      if (tracksReservations) {
        uploadScope.recent.set(extendedFile.file_id, extendedFile);
      }
    }
    filesRef.current = filesWithProcessedUploads;

    for (const { extendedFile, preview, resizeDetails, recovery } of acceptedUploads) {
      if (resizeDetails) {
        const { originalSize, newSize, compressionRatio } = resizeDetails;
        showToast({
          message: localize('com_info_image_resized', {
            0: (originalSize / (1024 * 1024)).toFixed(1),
            1: (newSize / (1024 * 1024)).toFixed(1),
            2: Math.round((1 - compressionRatio) * 100),
          }),
          status: 'success',
          duration: 3000,
        });
      }

      const targetToolResource =
        extendedFile.tool_resource ?? params?.additionalMetadata?.tool_resource;
      if (
        extendedFile.file?.type.startsWith('image/') === true &&
        !(
          targetToolResource === EToolResources.execute_code &&
          isSvgMimeType(extendedFile.file.type)
        )
      ) {
        loadImage(extendedFile, preview, recovery);
        continue;
      }

      await startUpload(extendedFile, recovery);
    }

    return acceptedUploads.length > 0;
  };

  const handleFiles = async (
    _files: FileList | File[],
    _toolResource?: string,
    uploadLifecycle?: UploadLifecycleCallbacks,
  ): Promise<boolean> => {
    const lifecycle = captureUploadLifecycle(_toolResource, uploadLifecycle);
    /** `FileList` is live: copy it before yielding, as callers reset the input synchronously */
    const fileList = Array.from(_files);
    const assignedFileId = lifecycle?.fileId;
    const assignedRecovery: UploadRecovery | undefined =
      assignedFileId && lifecycle
        ? { ...lifecycle, status: 'staged', composerIndex: index }
        : undefined;
    if (assignedFileId && assignedRecovery) {
      const previous = uploadErrorCallbacks.get(assignedFileId);
      if (previous?.held === true) {
        /** A held chip's X keeps removing it while its file waits for the queue and config;
         * processing replaces this disposal once it stages the file. */
        assignedRecovery.dispose = previous.dispose;
      } else if (previous) {
        clearUploadRecovery(assignedFileId);
      }
      uploadErrorCallbacks.set(assignedFileId, assignedRecovery);
      const file = fileList[0];
      if (file && lifecycle.pastedText != null && lifecycle.shouldCommit?.() !== false) {
        const staged: ExtendedFile = {
          file_id: assignedFileId,
          file,
          filename: file.name,
          type: file.type,
          size: file.size,
          progress: 0,
          pastedText: lifecycle.pastedText,
          replacesFileId: lifecycle.replacesFileId,
          tool_resource: _toolResource,
        };
        assignedRecovery.dispose = () => {
          assignedRecovery.dispose = undefined;
          deleteFileById(assignedFileId, (current) => current.get(assignedFileId)?.file === file);
          uploadScope.recent.delete(assignedFileId);
          const remaining = new Map(filesRef.current);
          remaining.delete(assignedFileId);
          filesRef.current = remaining;
        };
        addFile(
          staged,
          () => assignedRecovery.status !== 'canceled' && lifecycle.isCurrent?.() !== false,
        );
        uploadScope.recent.set(assignedFileId, staged);
        filesRef.current = new Map(filesRef.current).set(assignedFileId, staged);
      }
    }
    const releaseAssignedRecovery = () => {
      if (assignedFileId && uploadErrorCallbacks.get(assignedFileId) === assignedRecovery) {
        failUploadRecovery(assignedFileId)?.dispose?.();
      }
    };
    /** Started before queueing so every waiting batch shares one bounded config window */
    const configReady = isConfigPending ? waitForConfig() : undefined;
    const previousProcessing = uploadScope.queue;
    let releaseProcessing: () => void = () => undefined;
    uploadScope.queue = new Promise<void>((resolve) => {
      releaseProcessing = resolve;
    });

    try {
      await previousProcessing;
      await configReady;
      if (lifecycle?.shouldCommit?.() === false) {
        releaseAssignedRecovery();
        setFilesLoading(false);
        return false;
      }
      const accepted = await processFiles(fileList, _toolResource, lifecycle, assignedRecovery);
      if (!accepted) {
        releaseAssignedRecovery();
      }
      return accepted;
    } catch (error) {
      releaseAssignedRecovery();
      throw error;
    } finally {
      releaseProcessing();
    }
  };

  /** Shows a chip for each file whose bytes are still on the way, such as a SharePoint download,
   * held like an upload in flight: Send waits for it and its X removes it. `attach` uploads the
   * fetched file under the chip's id, so the chip keeps its place, and resolves false when the
   * chip was removed first or the file was refused; `drop` removes a chip whose file never came. */
  const holdFiles = (pending: Pick<ExtendedFile, 'filename' | 'type' | 'size'>[]) =>
    pending.map((entry) => {
      const file_id = v4();
      const recovery: UploadRecovery = { status: 'staged', composerIndex: index, held: true };
      const release = () =>
        deleteFileById(file_id, (current) => {
          const held = current.get(file_id);
          return held != null && held.file == null;
        });
      recovery.dispose = () => {
        recovery.dispose = undefined;
        release();
      };
      uploadErrorCallbacks.set(file_id, recovery);
      addFile({ ...entry, file_id, progress: 0 });
      const take = () => {
        if (uploadErrorCallbacks.get(file_id) !== recovery) return false;
        uploadErrorCallbacks.delete(file_id);
        return true;
      };
      return {
        attach: async (
          file: File,
          toolResource?: string,
          lifecycle?: UploadLifecycleCallbacks,
        ): Promise<boolean> => {
          /** `handleFiles` takes the chip over from this held recovery. */
          if (uploadErrorCallbacks.get(file_id) !== recovery) return false;
          try {
            const accepted = await handleFiles([file], toolResource, {
              ...lifecycle,
              fileId: file_id,
            });
            if (!accepted) release();
            return accepted;
          } catch (error) {
            take();
            release();
            throw error;
          }
        },
        drop: () => {
          take();
          release();
        },
      };
    });

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>, _toolResource?: string) => {
    event.stopPropagation();
    if (event.target.files) {
      setFilesLoading(true);
      handleFiles(event.target.files, _toolResource);
      // reset the input
      event.target.value = '';
    }
  };

  const abortUpload = (fileId?: string) => {
    if (fileId) {
      clearUploadRecovery(fileId, { canceled: true });
      return;
    }
    for (const uploadId of Array.from(uploadErrorCallbacks.keys())) {
      clearUploadRecovery(uploadId, { canceled: true });
    }
  };

  return {
    handleFileChange,
    handleFiles,
    holdFiles,
    captureUploadLifecycle,
    abortUpload,
    pdfRoute,
    setFiles,
    files,
  };
};

export const useFileHandlingNoChatContext = (
  params: UseFileHandling | undefined,
  fileState: FileHandlingState,
) => useFileHandlingCore(params, fileState);

const useFileHandling = (params?: UseFileHandling) => {
  const { files, setFiles, setFilesLoading, conversation, index } = useChatContext();
  const ephemeralAgent = useRecoilValue(
    ephemeralAgentByConvoId(conversation?.conversationId ?? Constants.NEW_CONVO),
  );

  return useFileHandlingCore(params, {
    index,
    files,
    setFiles,
    conversation,
    setFilesLoading,
    executeCode: ephemeralAgent?.[EToolResources.execute_code] === true,
  });
};

export default useFileHandling;
