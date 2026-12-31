import { useId, useState, useEffect, useCallback, useMemo } from 'react';
import copy from 'copy-to-clipboard';
import { Download } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import {
  Radio,
  Shimmer,
  OGDialog,
  ErrorCard,
  OGDialogContent,
  OGDialogTitle,
  OGDialogDescription,
} from '@librechat/client';
import {
  getFileExtension,
  getPreviewKind,
  isExtractedTextPreviewLoading,
  isXmlMime,
  shouldUseExtractedTextPreview,
  shouldUseSharedFileDownload,
} from '@librechat/chat';
import type { TFile } from 'librechat-data-provider';
import {
  useFilePreview,
  useFilePreviewBlob,
  useFileDownload,
  useSharedFileDownload,
} from '~/data-provider';
import { getDownloadFilename, logger, sortPagesByRelevance, triggerDownload } from '~/utils';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { getResponseStatus } from '~/utils/errors';
import { useShareContext } from '~/Providers';
import { useLocalize } from '~/hooks';

interface FilePreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  fileName: string;
  fileId?: string;
  filePath?: string;
  relevance?: number;
  pages?: number[];
  pageRelevance?: Record<number, number>;
  fileType?: string;
  fileSource?: string;
  fileSize?: number;
  deliveryPath?: TFile['llmDeliveryPath'];
  /** The project the file may belong to when the viewer did not add it. */
  projectId?: string | null;
  /** Where focus returns on close when the dialog is opened without a trigger. */
  triggerRef?: React.RefObject<HTMLElement | null>;
}

function isUnavailable(error: unknown) {
  const status = getResponseStatus(error);
  return status === 403 || status === 404 || status === 410;
}

type PreviewView = 'original' | 'text';

/** The view a text-delivered PDF opens on when its original is stored. */
export const DEFAULT_PREVIEW_VIEW: PreviewView = 'original';

/** Browsers accept a PDF whose `%PDF-` header starts within the first 1024 bytes. */
export async function isPdfBlob(blob: Blob): Promise<boolean> {
  const head = await blob.slice(0, 1024).text();
  return head.includes('%PDF-');
}

/** Formats bytes with unit suffix (differs from ~/utils/formatBytes which returns a raw number). */
export function formatBytes(bytes: number): string {
  if (bytes >= 1048576) {
    return `${(bytes / 1048576).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}

/** A file's kind for display: acronyms and extensions as they are, words
 *  through the locale. */
export function getDisplayType(
  localize: ReturnType<typeof useLocalize>,
  fileType?: string,
  fileName?: string,
): string {
  if (fileType) {
    if (fileType.includes('pdf')) {
      return 'PDF';
    }
    if (fileType.includes('spreadsheet') || fileType.includes('excel')) {
      return localize('com_ui_file_type_spreadsheet');
    }
    if (fileType.includes('presentation') || fileType.includes('powerpoint')) {
      return localize('com_ui_file_type_presentation');
    }
    if (fileType.includes('word') || fileType.includes('document')) {
      return localize('com_ui_file_type_document');
    }
    if (fileType.includes('image')) {
      return localize('com_ui_file_type_image');
    }
    if (fileType.startsWith('text/')) {
      return fileType.split('/')[1]?.toUpperCase() || localize('com_ui_file_type_text');
    }
    if (fileType.includes('json')) {
      return 'JSON';
    }
    if (isXmlMime(fileType)) {
      return 'XML';
    }
  }
  const ext = fileName ? getFileExtension(fileName) : '';
  return ext ? ext.toUpperCase() : localize('com_ui_file');
}

export default function FilePreviewDialog({
  open,
  onOpenChange,
  fileName,
  fileId,
  relevance,
  pages,
  pageRelevance,
  fileType,
  fileSource,
  fileSize,
  deliveryPath,
  projectId,
  triggerRef,
}: FilePreviewDialogProps) {
  const localize = useLocalize();
  const viewLabelId = useId();
  const { useUser, useFileMap } = useMessagePartsHost();
  const user = useUser();
  const { shareId, projectId: sharedProjectId } = useShareContext();
  const fileMap = useFileMap();
  const textDelivery = shouldUseExtractedTextPreview(
    deliveryPath ?? (!shareId && fileId ? fileMap?.[fileId]?.llmDeliveryPath : undefined),
  );
  const kind = getPreviewKind(fileName, fileType, fileSource);
  /** A text-delivered PDF whose original is stored can show either; how the
   *  model receives the file never depends on which one the user views. */
  const dual = textDelivery && kind === 'pdf';
  const [view, setView] = useState<PreviewView>(DEFAULT_PREVIEW_VIEW);
  // Downloads own URLs; previews share bytes and create only their display URL.
  const { refetch: downloadOwned } = useFileDownload(user?.id ?? '', fileId, {
    direct: false,
    projectId,
  });
  const { refetch: downloadShared } = useSharedFileDownload(
    shareId,
    fileId,
    'download',
    sharedProjectId,
  );
  const { refetch: previewFile } = useFilePreviewBlob(
    user?.id,
    fileId,
    shareId,
    shareId ? sharedProjectId : projectId,
  );
  // A shared viewer must stay inside the share-scoped authorization boundary;
  // citation and retrieval previews do not carry a rewritten filepath signal.
  const useShared = shouldUseSharedFileDownload(shareId, fileId);
  const downloadFile = useShared ? downloadShared : downloadOwned;

  const [fileContent, setFileContent] = useState<string | null>(null);
  const [fileBlobUrl, setFileBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [blobError, setBlobError] = useState<unknown>(null);
  const [previewError, setPreviewError] = useState<'unavailable' | 'failed' | null>(null);
  const [blobAttempt, setBlobAttempt] = useState(0);
  const [blobRetrying, setBlobRetrying] = useState(false);
  const [blobRetryFailed, setBlobRetryFailed] = useState(false);
  const [isCopied, setIsCopied] = useState(false);

  const previewKind = textDelivery && !dual ? false : kind;
  /** A missing, unreadable or non-PDF original falls back to the extracted text. */
  const hasOriginal = dual && !previewError;
  const showExtractedText = textDelivery && (!hasOriginal || view === 'text');
  const checkAccess = !kind && !textDelivery;
  const previewScope = `${open}:${fileId ?? ''}:${view}:${shareId ?? ''}:${projectId ?? ''}:${sharedProjectId ?? ''}`;
  const extractedQuery = useFilePreview(
    fileId,
    {
      enabled: open && (showExtractedText || checkAccess) && !!fileId,
      ...(checkAccess && { accessOnly: true }),
    },
    shareId,
    shareId ? sharedProjectId : (projectId ?? undefined),
  );
  const {
    data: extractedPreview,
    isInitialLoading: extractedTextLoading,
    isError: extractedTextError,
    error: extractionError,
  } = extractedQuery;
  const extractedFailed =
    (checkAccess && extractedTextError) ||
    (showExtractedText &&
      (extractedTextError ||
        extractedPreview?.status === 'failed' ||
        (extractedPreview?.status === 'ready' && extractedPreview.text == null)));
  const extractedFailure = useQueryFailure(
    {
      ...extractedQuery,
      data:
        extractedPreview?.status === 'ready' && extractedPreview.text != null
          ? extractedPreview
          : undefined,
      isError: extractedFailed,
      error: extractionError ?? (extractedFailed ? new Error('preview_failed') : null),
    },
    previewScope,
  );
  const downloadFilename = getDownloadFilename(fileName, fileId, fileSource, fileType);
  const displayedText = showExtractedText ? (extractedPreview?.text ?? null) : fileContent;
  const isLoading =
    (checkAccess && extractedTextLoading) ||
    (!showExtractedText && loading) ||
    (showExtractedText &&
      isExtractedTextPreviewLoading(
        extractedPreview?.status,
        extractedTextLoading,
        extractedTextError,
      ));
  const unavailable =
    showExtractedText || checkAccess
      ? extractedFailure != null && isUnavailable(extractedFailure.error)
      : previewError === 'unavailable';
  let activeFailure: typeof extractedFailure = null;
  if (showExtractedText || checkAccess) {
    activeFailure = extractedFailure;
  } else if (previewError != null) {
    activeFailure = {
      error: blobError ?? (previewError === 'unavailable' ? { status: 404 } : null),
      isRetrying: blobRetrying,
      manualRetryFailed: blobRetryFailed,
      retry: () => {
        if (blobRetrying) {
          return;
        }
        setBlobRetrying(true);
        setBlobAttempt((count) => count + 1);
      },
    };
  }
  const hasPreviewError = activeFailure != null;

  useEffect(() => {
    setFileContent(null);
    setFileBlobUrl(null);
    setPreviewError(null);
    setBlobError(null);
    setBlobRetrying(false);
    setBlobRetryFailed(false);
    setBlobAttempt(0);
    setLoading(false);
  }, [open, fileId, previewKind, shareId, user?.id, projectId, sharedProjectId]);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | undefined;
    if (!open || !fileId || !previewKind) {
      return;
    }

    const isRetry = blobAttempt > 0;
    if (!isRetry) {
      setLoading(true);
    }
    const load = async () => {
      try {
        const { data: blob, error } = await previewFile();
        if (error) {
          throw error;
        }
        if (!blob) {
          throw new Error('Preview download unavailable');
        }
        if (cancelled) {
          return;
        }
        if (previewKind === 'pdf' && !(await isPdfBlob(blob))) {
          throw new Error('Preview original is not a PDF');
        }
        if (cancelled) {
          return;
        }
        setPreviewError(null);
        setBlobError(null);
        setBlobRetryFailed(false);
        if (previewKind === 'text') {
          const text = await blob.text();
          if (!cancelled) {
            setFileContent(text);
          }
        } else {
          objectUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
          setFileBlobUrl(objectUrl);
        }
      } catch (error) {
        if (!cancelled) {
          const isMissing = isUnavailable(error);
          setBlobError(error);
          setPreviewError(isMissing ? 'unavailable' : 'failed');
          if (isRetry && !isMissing) {
            setBlobRetryFailed(true);
          }
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
          setBlobRetrying(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [
    open,
    fileId,
    previewKind,
    previewFile,
    shareId,
    user?.id,
    projectId,
    sharedProjectId,
    blobAttempt,
  ]);

  const handleDownload = useCallback(async () => {
    if (!fileId) {
      return;
    }
    try {
      const result = await downloadFile();
      if (result.error || !result.data) {
        return;
      }
      triggerDownload(result.data, downloadFilename);
    } catch (err) {
      logger.error('[FilePreviewDialog] Download failed:', err);
    }
  }, [downloadFile, downloadFilename, fileId]);

  useEffect(() => {
    if (!open) {
      setIsCopied(false);
    }
  }, [open]);

  useEffect(() => {
    setView(DEFAULT_PREVIEW_VIEW);
  }, [open, fileId]);

  const viewOptions = useMemo(
    () => [
      { value: 'original', label: localize('com_ui_preview_original') },
      { value: 'text', label: localize('com_ui_preview_extracted_text') },
    ],
    [localize],
  );

  const handleCopy = useCallback(() => {
    if (!displayedText) {
      return;
    }
    copy(displayedText, { format: 'text/plain' });
    setIsCopied(true);
    setTimeout(() => setIsCopied(false), 3000);
  }, [displayedText]);

  const displayType = useMemo(
    () => getDisplayType(localize, fileType, fileName),
    [localize, fileType, fileName],
  );
  const sortedPages = useMemo(
    () => (pages && pageRelevance ? sortPagesByRelevance(pages, pageRelevance) : pages),
    [pages, pageRelevance],
  );

  const metaParts: string[] = [displayType];
  if (relevance != null && relevance > 0) {
    metaParts.push(`${localize('com_ui_relevance')}: ${Math.round(relevance * 100)}%`);
  }
  if (fileSize != null && fileSize > 0) {
    metaParts.push(formatBytes(fileSize));
  }
  if (sortedPages && sortedPages.length > 0) {
    metaParts.push(localize('com_file_pages', { pages: sortedPages.join(', ') }));
  }

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogContent
        className="flex w-full max-w-4xl flex-col !overflow-hidden"
        showCloseButton={true}
      >
        <div className="shrink-0 pe-6">
          <OGDialogTitle className="truncate text-base">{fileName}</OGDialogTitle>
          <div className="mt-0.5 flex items-center gap-3">
            <OGDialogDescription className="min-w-0 truncate">
              {metaParts.join(' · ')}
            </OGDialogDescription>
            {fileId && !unavailable && previewError !== 'unavailable' && (
              <button
                type="button"
                onClick={handleDownload}
                className="text-text-secondary hover:text-text-primary focus-visible:ring-focus-subtle inline-flex shrink-0 items-center gap-1 text-xs transition-colors focus-visible:ring-2 focus-visible:outline-hidden"
                aria-label={`${localize(hasOriginal ? 'com_ui_download_original' : 'com_ui_download')} ${fileName}`}
              >
                <Download className="size-3" aria-hidden="true" />
                {localize(hasOriginal ? 'com_ui_download_original' : 'com_ui_download')}
              </button>
            )}
          </div>
          {hasOriginal && (
            <div className="mt-3">
              <span id={viewLabelId} className="sr-only">
                {localize('com_ui_preview_view')}
              </span>
              <Radio
                size="sm"
                options={viewOptions}
                value={view}
                onChange={(value) => setView(value === 'text' ? 'text' : 'original')}
                aria-labelledby={viewLabelId}
              />
            </div>
          )}
        </div>

        <div className="relative min-h-0 flex-1 overflow-y-auto pt-4">
          {isLoading && !hasPreviewError && (
            <div className="bg-surface-secondary text-text-secondary flex h-60 items-center justify-center rounded-lg">
              <Shimmer className="text-sm">{localize('com_ui_loading')}</Shimmer>
            </div>
          )}
          {hasPreviewError && activeFailure != null && (
            <ErrorCard
              inline
              message={localize(
                unavailable ? 'com_ui_exhibit_shared_gone' : 'com_files_load_failed',
              )}
              manualRetryFailed={!unavailable && activeFailure.manualRetryFailed}
              action={
                unavailable ? undefined : retryAction(activeFailure, localize('com_ui_retry'))
              }
            />
          )}
          {fileBlobUrl && !showExtractedText && (
            <iframe
              src={fileBlobUrl}
              title={`${localize('com_ui_preview')}: ${fileName}`}
              className="border-border-light h-[70vh] w-full rounded-lg border"
            />
          )}
          {displayedText !== null && !isLoading && !hasPreviewError && (
            <>
              <div className="pointer-events-none sticky top-0 z-10 flex justify-end pe-1">
                <CopyButton
                  isCopied={isCopied}
                  onClick={handleCopy}
                  iconOnly
                  label={localize('com_ui_copy')}
                  className="bg-surface-secondary pointer-events-auto rounded-lg"
                />
              </div>
              <div className="bg-surface-secondary -mt-8 rounded-lg p-4">
                <pre className="text-text-primary pe-8 font-mono text-sm leading-6 break-words whitespace-pre-wrap">
                  {displayedText}
                </pre>
              </div>
            </>
          )}
          {!previewKind && !showExtractedText && !isLoading && !hasPreviewError && (
            <div className="bg-surface-secondary flex h-32 items-center justify-center rounded-lg">
              <span className="text-text-secondary text-sm">
                {localize('com_ui_preview_unavailable')}
              </span>
            </div>
          )}
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
