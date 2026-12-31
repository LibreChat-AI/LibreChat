import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { v4 } from 'uuid';
import * as Ariakit from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import {
  Eye,
  Trash,
  Folder,
  File as FileGlyph,
  FileImage,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Link2,
  Plus,
  Upload,
  X,
} from 'lucide-react';
import {
  EmptyState,
  cn,
  Button,
  Chip,
  ErrorCard,
  DropdownPopup,
  FileUpload,
  InfoHoverCard,
  OGDialog,
  TooltipAnchor,
  labelVariants,
  useToastContext,
} from '@librechat/client';
import {
  defaultAgentCapabilities,
  EToolResources,
  FileContext,
  getClientLimit,
  MAX_CHAT_PROJECT_FILES,
  PermissionTypes,
  Permissions,
  mbToBytes,
  inferMimeType,
  convertStringsToRegex,
  canToolResourceConsume,
  getFileSearchAccept,
} from 'librechat-data-provider';
import type {
  TFile,
  TError,
  RegexLike,
  TFileUpload,
  TChatProjectFile,
  TChatProjectsConfig,
} from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import {
  useAddProjectFileMutation,
  useGetStartupConfig,
  useProjectAvailableFilesInfiniteQuery,
  useProjectFilesQuery,
  useRemoveProjectFileMutation,
  useUploadFileMutation,
} from '~/data-provider';
import FilePreviewDialog, {
  getDisplayType,
} from '~/components/Chat/Messages/Content/FilePreviewDialog';
import useLoadFailure, {
  retryAction,
  useQueryFailure,
  useStaleFailure,
} from '~/hooks/useLoadFailure';
import { useAgentCapabilities, useGetAgentsConfig, useHasAccess, useLocalize } from '~/hooks';
import { CatalogContent } from '~/components/Chat/Input/Composer/Catalog';
import { NotificationSeverity, type LocalizeFunction } from '~/common';
import { OverflowTooltip, ScrollSentinel } from '~/components/ui';
import FileGrid from '~/components/Chat/Input/Composer/Files';
import { getResponseErrorCode } from '~/utils/errors';
import ProjectFileDialog from './ProjectFileDialog';
import LoadError from '~/components/ui/LoadError';
import { formatProjectCount } from './format';
import { FilesSkeleton } from './Skeletons';
import { formatFileSize } from '~/utils';

type ProjectResourcesProps = {
  headingId?: string;
  project: { _id: string; fileCount?: number; owner?: string };
  /** Whether the person may add and remove files; everybody here may open them. */
  canEdit?: boolean;
};

type UploadState = {
  id: string;
  filename: string;
  file: File;
  fileId?: string;
  errorMessage?: string;
  status: 'processing' | 'failed';
  /** Refused by a `projects.files` limit before upload: retrying cannot change that. */
  refused?: boolean;
};

const getUploadErrorMessage = (error: unknown, localize: LocalizeFunction): string => {
  const uploadError = error as TError | undefined;
  if (uploadError?.code === 'ERR_CANCELED') {
    return localize('com_error_files_upload_canceled');
  }
  const responseData = uploadError?.response?.data;
  if (typeof responseData?.message === 'string' && responseData.message.trim().length > 0) {
    const serverMessage = responseData.message.trim();
    const messageParams = responseData.messageParams;
    return (
      (messageParams
        ? localize(serverMessage as TranslationKeys, messageParams)
        : localize(serverMessage as TranslationKeys)) || serverMessage
    );
  }
  return localize('com_error_files_upload');
};

type ProjectFileLimits = NonNullable<TChatProjectsConfig['files']>;

/** Names the file-search or `projects.files` limit a file breaks, so it is refused before upload. */
const getFileLimitMessage = (
  file: File,
  limits: ProjectFileLimits | undefined,
  supportedMimeTypes: RegexLike[] | undefined,
  localize: LocalizeFunction,
): string | undefined => {
  if (file.size === 0) {
    return localize('com_error_files_empty');
  }
  if (limits?.fileSizeLimit != null && file.size > mbToBytes(limits.fileSizeLimit)) {
    return localize('com_ui_project_file_too_large', { size: limits.fileSizeLimit });
  }
  const mimeType = inferMimeType(file.name, file.type);
  const baseMimeType = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!canToolResourceConsume(EToolResources.file_search, baseMimeType)) {
    return localize('com_ui_project_file_type_unsupported');
  }
  if (supportedMimeTypes != null && !supportedMimeTypes.some((pattern) => pattern.test(mimeType))) {
    return localize('com_ui_project_file_type');
  }
  return undefined;
};

/** Attaching names the project limit a file breaks; any other failure reads the same. */
const getAssociationErrorMessage = (
  error: unknown,
  localize: LocalizeFunction,
  fileLimit: number,
  limits: ProjectFileLimits | undefined,
): string => {
  switch (getResponseErrorCode(error)) {
    case 'CHAT_PROJECT_FILES_OFF':
      return localize('com_ui_project_files_off');
    case 'CHAT_PROJECT_FILE_TOO_LARGE':
      return localize('com_ui_project_file_too_large', { size: limits?.fileSizeLimit ?? '' });
    case 'CHAT_PROJECT_FILE_TYPE':
      return localize('com_ui_project_file_type');
    case 'CHAT_PROJECT_CONFLICT':
      return localize('com_ui_project_file_conflict');
    case 'CHAT_PROJECT_STORAGE_LIMIT':
      return localize('com_ui_project_storage_limit', { size: limits?.totalSizeLimit ?? '' });
  }
  return (error as TError | undefined)?.response?.status === 409
    ? localize('com_ui_project_file_limit', { count: fileLimit })
    : localize('com_ui_project_file_attach_error');
};

const isEligibleFile = (file: TFile) =>
  file.embedded === true &&
  file.context === FileContext.message_attachment &&
  (!file.expiredAt || new Date(file.expiredAt).getTime() > Date.now());

function FileKindIcon({
  mimeType,
  filename,
  className,
}: {
  mimeType?: string;
  filename?: string;
  className?: string;
}) {
  const inferred = (mimeType || (filename ? inferMimeType(filename, '') : '')).toLowerCase();
  if (inferred.includes('spreadsheet') || inferred.includes('excel') || inferred.includes('csv')) {
    return <FileSpreadsheet className={className} aria-hidden="true" />;
  }
  if (inferred.startsWith('image/')) {
    return <FileImage className={className} aria-hidden="true" />;
  }
  if (
    inferred.includes('pdf') ||
    inferred.includes('word') ||
    inferred.includes('document') ||
    inferred.startsWith('text/')
  ) {
    return <FileText className={className} aria-hidden="true" />;
  }
  return <FileGlyph className={className} aria-hidden="true" />;
}

export default function ProjectResources({
  project,
  canEdit = true,
  headingId = 'project-resources-heading',
}: ProjectResourcesProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const { agentsConfig } = useGetAgentsConfig();
  const { fileSearchEnabled } = useAgentCapabilities(
    agentsConfig?.capabilities ?? defaultAgentCapabilities,
  );
  const { data: startupConfig } = useGetStartupConfig();
  const projectFileLimit = startupConfig?.projects?.maxFiles ?? MAX_CHAT_PROJECT_FILES;
  const fileLimits = startupConfig?.projects?.files;
  const supportedMimeTypes = useMemo(
    () =>
      fileLimits?.supportedMimeTypes != null
        ? convertStringsToRegex(fileLimits.supportedMimeTypes)
        : undefined,
    [fileLimits?.supportedMimeTypes],
  );
  const fileAccept = useMemo(() => getFileSearchAccept(supportedMimeTypes), [supportedMimeTypes]);
  const canUseFileSearch = useHasAccess({
    permissionType: PermissionTypes.FILE_SEARCH,
    permission: Permissions.USE,
  });
  const canUploadFromDevice = fileSearchEnabled && canUseFileSearch;
  const { showToast } = useToastContext();
  const inputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** The Add files button, or the heading while a full project keeps that button disabled. */
  const focusFallback = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        const add = addButtonRef.current;
        return add && !add.disabled ? add : headingRef.current;
      },
    }),
    [],
  );
  const fileTriggerRef = useRef<HTMLButtonElement | null>(null);
  const fileMenuId = useId();
  const [isFileMenuOpen, setIsFileMenuOpen] = useState(false);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [selection, setSelection] = useState<{
    file: TChatProjectFile;
    action: 'preview' | 'remove';
  } | null>(null);
  const [pickerSearch, setPickerSearch] = useState('');
  const deferredPickerSearch = useDeferredValue(pickerSearch);
  const [uploading, setUploading] = useState<UploadState[]>([]);
  const pendingUploadIdsRef = useRef(new Set<string>());
  const optimisticAttachedIdsRef = useRef(new Set<string>());
  const [optimisticAttachedIds, setOptimisticAttachedIds] = useState<string[]>([]);
  const filesQuery = useProjectFilesQuery(project._id);
  const { data: projectFiles, isLoading } = filesQuery;
  const filesFailure = useQueryFailure(filesQuery, project._id);
  const listedCount = projectFiles?.length;
  const [tracked, setTracked] = useState({ projectId: project._id, count: listedCount });
  const [announcement, setAnnouncement] = useState('');
  if (tracked.projectId !== project._id || tracked.count !== listedCount) {
    const isSameProject = tracked.projectId === project._id;
    const previous = tracked.count;
    setTracked({ projectId: project._id, count: listedCount });
    if (!isSameProject || previous == null || listedCount == null) {
      setAnnouncement('');
    } else {
      setAnnouncement(
        localize(
          listedCount > previous ? 'com_ui_project_file_added' : 'com_ui_project_file_removed',
        ),
      );
    }
  }
  const availableFilesQuery = useProjectAvailableFilesInfiniteQuery(
    project._id,
    { search: deferredPickerSearch || undefined, limit: 20 },
    { enabled: isPickerOpen },
  );
  const {
    data: availableFilesData,
    isLoading: isFilesLoading,
    isFetching: isFilesFetching,
    isFetchingNextPage,
    isError: isFilesError,
    hasNextPage,
    fetchNextPage,
    refetch: refetchFiles,
  } = availableFilesQuery;
  /** The projects and searches whose last error came from loading a further page, so Retry
   *  fetches that page again rather than refetching what is already listed. Each query
   *  keeps its own marker until that same query recovers. */
  const pageQueryKey = `${project._id}\u0000${deferredPickerSearch}`;
  const [failedPageKeys, setFailedPageKeys] = useState<ReadonlySet<string>>(() => new Set());
  const nextPageFailed = failedPageKeys.has(pageQueryKey);
  if (nextPageFailed && !isFilesError) {
    const next = new Set(failedPageKeys);
    next.delete(pageQueryKey);
    setFailedPageKeys(next);
  }
  const loadNextPage = () => {
    const requestKey = pageQueryKey;
    return fetchNextPage({ cancelRefetch: false }).then((result) => {
      setFailedPageKeys((previous) => {
        if (result.isError === previous.has(requestKey)) {
          return previous;
        }
        const next = new Set(previous);
        if (result.isError) {
          next.add(requestKey);
        } else {
          next.delete(requestKey);
        }
        return next;
      });
      return result;
    });
  };
  const pickerQuery = {
    ...availableFilesQuery,
    refetch: (options: { cancelRefetch: boolean }) =>
      nextPageFailed ? loadNextPage() : refetchFiles(options),
  };
  const pickerLoadFailure = useLoadFailure(pickerQuery, pageQueryKey);
  const pickerStaleFailure = useStaleFailure(pickerQuery, pageQueryKey);
  const uploadFile = useUploadFileMutation();
  const addFile = useAddProjectFileMutation();
  const removeFile = useRemoveProjectFileMutation();
  const attachedIds = useMemo(
    () => new Set((projectFiles ?? []).map((file) => file.file_id)),
    [projectFiles],
  );
  const availableFiles = useMemo(
    () => availableFilesData?.pages.flatMap((page) => page.files) ?? [],
    [availableFilesData?.pages],
  );
  const fileCount = projectFiles?.length ?? project.fileCount ?? 0;
  const getEffectiveFileCount = () => {
    let count = fileCount + pendingUploadIdsRef.current.size;
    for (const fileId of optimisticAttachedIdsRef.current) {
      if (!attachedIds.has(fileId)) {
        count++;
      }
    }
    return count;
  };
  const hasFileCapacity = getEffectiveFileCount() < projectFileLimit;

  useEffect(() => {
    const remaining = optimisticAttachedIds.filter((fileId) => !attachedIds.has(fileId));
    if (remaining.length !== optimisticAttachedIds.length) {
      const remainingSet = new Set(remaining);
      optimisticAttachedIdsRef.current = remainingSet;
      setOptimisticAttachedIds(remaining);
    }
  }, [attachedIds, optimisticAttachedIds]);

  useEffect(() => {
    if (
      isPickerOpen &&
      !isFilesLoading &&
      !isFilesError &&
      availableFiles.length === 0 &&
      hasNextPage &&
      !isFilesFetching
    ) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [
    availableFiles.length,
    fetchNextPage,
    hasNextPage,
    isFilesError,
    isFilesFetching,
    isFilesLoading,
    isPickerOpen,
  ]);
  useEffect(() => {
    setPickerSearch('');
  }, [project._id]);

  const addExistingFile = async (fileId: string) => {
    try {
      await addFile.mutateAsync({ projectId: project._id, file_id: fileId });
      setIsPickerOpen(false);
      setIsFileMenuOpen(false);
    } catch (error: unknown) {
      showToast({
        message: getAssociationErrorMessage(error, localize, projectFileLimit, fileLimits),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
    }
  };

  const runUpload = async (item: UploadState) => {
    let uploaded = false;
    try {
      let fileId = item.fileId;
      if (!fileId) {
        const formData = new FormData();
        formData.append('file', item.file, encodeURIComponent(item.file.name));
        formData.append('file_id', item.id);
        formData.append('endpoint', 'agents');
        formData.append('message_file', 'true');
        formData.append('tool_resource', EToolResources.file_search);
        const uploaded = (await uploadFile.mutateAsync(formData)) as TFileUpload;
        if (!uploaded.file_id || !isEligibleFile(uploaded)) {
          throw new Error('Uploaded file is not eligible for project search');
        }
        fileId = uploaded.file_id;
        setUploading((current) =>
          current.map((candidate) =>
            candidate.id === item.id ? { ...candidate, fileId } : candidate,
          ),
        );
      }
      uploaded = true;
      await addFile.mutateAsync({ projectId: project._id, file_id: fileId });
      pendingUploadIdsRef.current.delete(item.id);
      optimisticAttachedIdsRef.current.add(fileId);
      setOptimisticAttachedIds(Array.from(optimisticAttachedIdsRef.current));
      setUploading((current) => current.filter((candidate) => candidate.id !== item.id));
    } catch (error: unknown) {
      pendingUploadIdsRef.current.delete(item.id);
      const errorMessage = uploaded
        ? getAssociationErrorMessage(error, localize, projectFileLimit, fileLimits)
        : getUploadErrorMessage(error, localize);
      setUploading((current) =>
        current.map((candidate) =>
          candidate.id === item.id ? { ...candidate, errorMessage, status: 'failed' } : candidate,
        ),
      );
    }
  };

  /** runUpload reports its own failures per item, so workers never reject. */
  const processUploads = async (items: UploadState[]) => {
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const item = items[next++];
        await runUpload(item);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(getClientLimit('uploadConcurrency'), items.length) }, () =>
        worker(),
      ),
    );
  };

  const handleUploadChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (!selected.length || !canUploadFromDevice) {
      return;
    }
    const availableCapacity = Math.max(0, projectFileLimit - getEffectiveFileCount());
    /* Refused files never upload, so they take none of the remaining capacity. */
    const refused: UploadState[] = [];
    const valid: File[] = [];
    for (const file of selected) {
      const errorMessage = getFileLimitMessage(file, fileLimits, supportedMimeTypes, localize);
      if (errorMessage) {
        refused.push({
          id: v4(),
          filename: file.name,
          file,
          errorMessage,
          status: 'failed',
          refused: true,
        });
      } else {
        valid.push(file);
      }
    }
    const accepted: UploadState[] = valid.slice(0, availableCapacity).map((file) => ({
      id: v4(),
      filename: file.name,
      file,
      status: 'processing' as const,
    }));
    accepted.forEach((item) => pendingUploadIdsRef.current.add(item.id));
    if (refused.length || accepted.length) {
      setUploading((current) => [...current, ...refused, ...accepted]);
    }
    if (accepted.length) {
      void processUploads(accepted);
    }
    if (valid.length > accepted.length) {
      showToast({
        message: localize('com_ui_project_file_excess', {
          count: valid.length - accepted.length,
        }),
        severity: NotificationSeverity.WARNING,
        showIcon: true,
      });
    }
  };

  const remove = async (fileId: string): Promise<boolean> => {
    try {
      await removeFile.mutateAsync({ projectId: project._id, file_id: fileId });
      return true;
    } catch {
      showToast({
        message: localize('com_ui_project_file_remove_error'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
      return false;
    }
  };

  const selectedFile = selection?.file;
  const activeFile = selectedFile
    ? (projectFiles?.find((candidate) => candidate.file_id === selectedFile.file_id) ??
      selectedFile)
    : null;

  const retryUpload = (item: UploadState) => {
    if (pendingUploadIdsRef.current.has(item.id) || (!item.fileId && !canUploadFromDevice)) {
      return;
    }
    if (
      !item.fileId &&
      getFileLimitMessage(item.file, fileLimits, supportedMimeTypes, localize) != null
    ) {
      return;
    }
    if (getEffectiveFileCount() >= projectFileLimit) {
      showToast({
        message: localize('com_ui_project_file_excess', { count: 1 }),
        severity: NotificationSeverity.WARNING,
        showIcon: true,
      });
      return;
    }
    pendingUploadIdsRef.current.add(item.id);
    setUploading((current) =>
      current.map((candidate) =>
        candidate.id === item.id
          ? { ...candidate, errorMessage: undefined, status: 'processing' }
          : candidate,
      ),
    );
    void runUpload({ ...item, errorMessage: undefined, status: 'processing' });
  };

  const dismissUpload = (id: string) => {
    pendingUploadIdsRef.current.delete(id);
    setUploading((current) => current.filter((item) => item.id !== id));
  };

  const totalShownCount = fileCount + uploading.filter((u) => u.status === 'processing').length;

  return (
    <section className="flex min-w-0 flex-col gap-3" aria-labelledby={headingId}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2
            ref={headingRef}
            tabIndex={-1}
            id={headingId}
            className={cn(labelVariants({ variant: 'section' }), 'outline-hidden')}
          >
            {localize('com_ui_project_files')}
          </h2>
          <InfoHoverCard
            text={`${localize('com_ui_project_files_help')} ${localize('com_ui_project_files_retrieval_only')}`}
            label={localize('com_ui_project_files_info')}
          />
          {totalShownCount > 0 && (
            <span className="text-text-tertiary text-xs tabular-nums">
              {localize('com_ui_project_file_usage', {
                used: formatProjectCount(totalShownCount, locale),
                limit: formatProjectCount(projectFileLimit, locale),
              })}
            </span>
          )}
        </div>
        {canEdit && (
          <FileUpload ref={inputRef} accept={fileAccept} handleFileChange={handleUploadChange}>
            <DropdownPopup
              portal={true}
              focusLoop={true}
              unmountOnHide={true}
              menuId={fileMenuId}
              isOpen={isFileMenuOpen}
              setIsOpen={setIsFileMenuOpen}
              trigger={
                <Ariakit.MenuButton
                  ref={addButtonRef}
                  aria-label={localize('com_ui_project_add_files')}
                  disabled={!hasFileCapacity || uploadFile.isLoading || addFile.isLoading}
                  render={<Button type="button" variant="ghost" size="sm" />}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {localize('com_ui_add')}
                </Ariakit.MenuButton>
              }
              items={[
                ...(canUploadFromDevice
                  ? [
                      {
                        label: localize('com_ui_project_upload_file'),
                        icon: <Upload className="text-text-secondary size-4" aria-hidden="true" />,
                        onClick: () => inputRef.current?.click(),
                      },
                    ]
                  : []),
                {
                  label: localize('com_ui_project_choose_file'),
                  icon: <Link2 className="text-text-secondary size-4" aria-hidden="true" />,
                  onClick: () => setIsPickerOpen(true),
                  hideOnClick: false,
                  render: (props) => <button {...props} />,
                },
              ]}
            />
          </FileUpload>
        )}
      </div>

      {canEdit && project.owner != null && (
        <p className="text-text-secondary text-xs" role="note">
          {localize('com_ui_project_file_stays')}
        </p>
      )}
      {canEdit && !hasFileCapacity && (
        <p className="text-text-secondary text-xs" role="note">
          {localize('com_ui_project_file_limit', { count: projectFileLimit })}
        </p>
      )}
      {filesFailure != null && (
        <ErrorCard
          message={localize('com_ui_project_files_error')}
          manualRetryFailed={filesFailure.manualRetryFailed}
          action={retryAction(filesFailure, localize('com_ui_retry'))}
        />
      )}
      {filesFailure == null && isLoading && <FilesSkeleton />}
      {!isLoading &&
        (filesFailure == null || Boolean(uploading.length || projectFiles?.length)) && (
          <>
            <div className="sr-only" role="status" aria-live="polite">
              {announcement}
            </div>
            {!uploading.length && !projectFiles?.length ? (
              <EmptyState icon={Folder} title={localize('com_ui_none_yet')} />
            ) : (
              <div
                className="flex min-w-0 flex-col gap-1"
                role="list"
                aria-label={localize('com_ui_project_files')}
              >
                {uploading.map((item) => {
                  const typeLabel = getDisplayType(localize, item.file.type, item.filename);
                  const sizeLabel =
                    typeof item.file.size === 'number' ? formatFileSize(item.file.size) : null;
                  const meta = [typeLabel, sizeLabel].filter(Boolean).join(' · ');
                  return (
                    <div
                      key={item.id}
                      role="listitem"
                      aria-describedby={item.errorMessage ? `${item.id}-error` : undefined}
                      className="flex flex-wrap items-center gap-3 rounded-lg px-2 py-2"
                    >
                      {item.status === 'processing' ? (
                        <FileKindIcon
                          mimeType={item.file.type}
                          filename={item.filename}
                          className="text-text-secondary size-4 shrink-0"
                        />
                      ) : (
                        <FilePlus2
                          className="text-text-destructive size-4 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <span dir="auto" className="text-text-primary block truncate text-sm">
                          {item.filename}
                        </span>
                        {meta ? (
                          <span className="text-text-secondary block truncate text-xs tabular-nums">
                            {meta}
                          </span>
                        ) : null}
                      </div>
                      <Chip
                        tone={item.status === 'processing' ? 'neutral' : 'error'}
                        size="sm"
                        shape="round"
                      >
                        {item.status === 'processing'
                          ? localize('com_ui_project_file_processing')
                          : localize('com_ui_project_file_failed')}
                      </Chip>
                      {item.errorMessage && (
                        <p
                          id={`${item.id}-error`}
                          role="alert"
                          className="text-text-destructive basis-full text-xs"
                        >
                          {item.errorMessage}
                        </p>
                      )}
                      {item.status === 'failed' && (
                        <div className="flex basis-full items-center justify-end gap-1">
                          {item.refused !== true && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={!item.fileId && !canUploadFromDevice}
                              onClick={() => retryUpload(item)}
                            >
                              {localize('com_ui_retry')}
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8 shrink-0"
                            aria-label={localize('com_ui_project_dismiss_upload', {
                              name: item.filename,
                            })}
                            onClick={() => dismissUpload(item.id)}
                          >
                            <X className="size-4" aria-hidden="true" />
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
                {projectFiles?.map((file) => {
                  const displayName = file.filename || localize('com_files_unnamed');
                  const typeLabel = getDisplayType(localize, file.type, file.filename);
                  const sizeLabel =
                    typeof file.bytes === 'number' ? formatFileSize(file.bytes) : null;
                  const adder = file.addedBy
                    ? localize('com_ui_project_file_added_by', { name: file.addedBy })
                    : null;
                  const meta = [typeLabel, sizeLabel, adder].filter(Boolean).join(' · ');
                  return (
                    <div
                      key={file.file_id}
                      role="listitem"
                      className="flex min-w-0 items-center gap-3 rounded-lg px-2 py-1.5"
                    >
                      <FileKindIcon
                        mimeType={file.type}
                        filename={file.filename}
                        className="text-text-secondary size-4 shrink-0"
                      />
                      <span className="min-w-0 flex-1">
                        <OverflowTooltip
                          description={displayName}
                          side="top"
                          render={
                            <span
                              data-overflow-target=""
                              dir="auto"
                              className="text-text-primary block truncate text-start text-sm font-normal"
                            >
                              {displayName}
                            </span>
                          }
                        />
                        {meta ? (
                          <span className="text-text-secondary block truncate text-start text-xs tabular-nums">
                            {meta}
                          </span>
                        ) : null}
                      </span>
                      {file.availability !== 'ready' && (
                        <Chip tone="error" size="sm" shape="round">
                          {localize('com_ui_project_file_unavailable')}
                        </Chip>
                      )}
                      <div className="flex shrink-0 items-center">
                        {file.availability === 'ready' && (
                          <TooltipAnchor
                            description={localize('com_ui_preview')}
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label={localize('com_ui_composer_preview_file', {
                                  0: displayName,
                                })}
                                onClick={(event) => {
                                  fileTriggerRef.current = event.currentTarget;
                                  setSelection({ file, action: 'preview' });
                                }}
                              >
                                <Eye className="size-4" aria-hidden="true" />
                              </Button>
                            }
                          />
                        )}
                        {canEdit && (
                          <TooltipAnchor
                            description={localize('com_ui_delete')}
                            render={
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label={localize('com_ui_delete_var', { 0: displayName })}
                                onClick={(event) => {
                                  fileTriggerRef.current = event.currentTarget;
                                  setSelection({ file, action: 'remove' });
                                }}
                              >
                                <Trash className="size-4" aria-hidden="true" />
                              </Button>
                            }
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

      {selection?.action === 'preview' && activeFile?.availability === 'ready' && (
        <FilePreviewDialog
          open
          onOpenChange={(open) => {
            if (!open) setSelection(null);
          }}
          fileName={activeFile.filename || localize('com_files_unnamed')}
          fileId={activeFile.file_id}
          fileType={activeFile.type}
          fileSize={activeFile.bytes}
          projectId={project._id}
          triggerRef={fileTriggerRef}
        />
      )}
      {canEdit && selection?.action === 'remove' && activeFile && (
        <ProjectFileDialog
          onClose={() => setSelection(null)}
          file={activeFile}
          onRemove={remove}
          isRemoving={removeFile.isLoading}
          triggerRef={fileTriggerRef}
          fallbackTriggerRef={focusFallback}
        />
      )}

      <OGDialog
        open={isPickerOpen}
        onOpenChange={(open) => {
          setIsPickerOpen(open);
          if (!open) {
            setIsFileMenuOpen(false);
          }
        }}
        /* The menu closes with the picker, so its item cannot take focus back. */
        triggerRef={addButtonRef}
      >
        {isPickerOpen ? (
          <CatalogContent
            title={localize('com_ui_project_choose_file')}
            searchLabel={localize('com_ui_search_files')}
            search={pickerSearch}
            onSearchChange={setPickerSearch}
          >
            <FileGrid
              query={deferredPickerSearch.trim().toLowerCase()}
              view="all"
              onAttach={(file) => void addExistingFile(file.file_id)}
              source={{
                files: availableFiles,
                /* A further page can still hold a match for the current search. */
                isLoading: isFilesLoading || isFetchingNextPage,
                isError: isFilesError,
                refetch: () => refetchFiles({ cancelRefetch: false }),
                failure: pickerLoadFailure,
              }}
              disabled={addFile.isLoading || !hasFileCapacity}
              emptyText={
                deferredPickerSearch
                  ? localize('com_ui_no_search_results')
                  : localize('com_ui_project_no_eligible_files')
              }
            />
            {/* A later page that fails keeps the loaded cards; the grid only shows
                its own retry while nothing has loaded. */}
            {pickerStaleFailure != null && availableFiles.length > 0 && (
              <LoadError
                beside
                className="mt-3"
                title={localize('com_ui_project_files_error')}
                failure={pickerStaleFailure}
              />
            )}
            {!isFilesLoading && (
              <ScrollSentinel
                hasMore={hasNextPage === true}
                loading={isFetchingNextPage}
                disabled={isFilesError || nextPageFailed || pickerStaleFailure != null}
                onReach={() => void loadNextPage()}
              />
            )}
          </CatalogContent>
        ) : null}
      </OGDialog>
    </section>
  );
}
