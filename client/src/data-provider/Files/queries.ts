import { useRecoilValue } from 'recoil';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileSources, QueryKeys, DynamicQueryKeys, dataService } from 'librechat-data-provider';
import type { QueryObserverResult, UseQueryOptions } from '@tanstack/react-query';
import type t from 'librechat-data-provider';
import {
  addFileToCache,
  getDownloadFilename,
  registerDownloadFilename,
  unregisterDownloadFilename,
} from '~/utils';
import { getResponseStatus } from '~/utils/errors';
import { isEphemeralAgent } from '~/common';
import store from '~/store';

export function useFileCatalog(filter: t.FileCatalogFilter, enabled: boolean) {
  const queriesEnabled = useRecoilValue(store.queriesEnabled);
  return useInfiniteQuery(
    [QueryKeys.fileCatalog, filter],
    ({ pageParam, signal }) => dataService.getFileCatalog(filter, pageParam, signal),
    {
      enabled: enabled && queriesEnabled,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    },
  );
}

export function useFileCatalogPreview(search: string, enabled: boolean) {
  const queriesEnabled = useRecoilValue(store.queriesEnabled);
  return useQuery(
    [QueryKeys.fileCatalog, 'preview', search],
    ({ signal }) => dataService.getFileCatalog({ search, view: 'all' }, undefined, signal),
    { enabled: enabled && queriesEnabled },
  );
}

export const useGetFiles = <TData = t.TFile[] | boolean>(
  config?: UseQueryOptions<t.TFile[], unknown, TData>,
): QueryObserverResult<TData, unknown> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.TFile[], unknown, TData>([QueryKeys.files], () => dataService.getFiles(), {
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    ...config,
    enabled: (config?.enabled ?? true) === true && queriesEnabled,
  });
};

export const useFilesInfiniteQuery = (
  params: t.FileListFilter & { limit?: number },
  config?: { enabled?: boolean },
) => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useInfiniteQuery<t.FileListPage>(
    [QueryKeys.filesPage, params],
    ({ pageParam, signal }) =>
      dataService.getFilesPage({ ...params, cursor: pageParam as string | undefined }, signal),
    {
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: 1,
      enabled: (config?.enabled ?? true) && queriesEnabled,
    },
  );
};

/**
 * A short, server-sorted page of the user's files for surfaces that only show
 * a handful of recent uploads (composer palette). Kept on a separate query key
 * so it never replaces the full `QueryKeys.files` list used by the files panel.
 */
export const useGetRecentFiles = <TData = t.TFile[]>(
  limit: number,
  config?: UseQueryOptions<t.TFile[], unknown, TData>,
): QueryObserverResult<TData, unknown> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.TFile[], unknown, TData>(
    [QueryKeys.files, 'recent', limit],
    () => dataService.getFiles({ limit }),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
      enabled: (config?.enabled ?? true) === true && queriesEnabled && limit > 0,
    },
  );
};

export const useGetAgentFiles = <TData = t.AgentFileEntry[]>(
  agentId: string | undefined,
  config?: UseQueryOptions<t.AgentFileEntry[], unknown, TData>,
): QueryObserverResult<TData, unknown> => {
  const queriesEnabled = useRecoilValue<boolean>(store.queriesEnabled);
  return useQuery<t.AgentFileEntry[], unknown, TData>(
    DynamicQueryKeys.agentFiles(agentId ?? ''),
    () => (agentId ? dataService.getAgentFiles(agentId) : Promise.resolve([])),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: true,
      ...config,
      enabled: (config?.enabled ?? true) === true && queriesEnabled && !isEphemeralAgent(agentId),
    },
  );
};

export const useGetFileConfig = <TData = t.TFileConfig>(
  config?: UseQueryOptions<t.TFileConfig, unknown, TData>,
): QueryObserverResult<TData, unknown> => {
  return useQuery<t.TFileConfig, unknown, TData>(
    [QueryKeys.fileConfig],
    () => dataService.getFileConfig(),
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      ...config,
    },
  );
};

type FileDownloadOptions = {
  source?: string | null;
  direct?: boolean;
  purpose?: 'download' | 'preview';
  /** The project the file may belong to when it is not the person's own. */
  projectId?: string | null;
};

export const isDirectDownloadSource = (source?: string | null): boolean =>
  source === FileSources.s3 || source === FileSources.cloudfront;

export const revokeDownloadURL = (url?: string | null): void => {
  if (!url?.startsWith('blob:')) {
    return;
  }
  unregisterDownloadFilename(url);
  window.URL.revokeObjectURL(url);
};

/**
 * A project chat also cites files that other members added. The person's own route refuses those,
 * and the project opens them while it lets the person in.
 */
async function fetchFile(userId: string, fileId: string, projectId?: string | null) {
  try {
    return await dataService.getFileDownload(userId, fileId);
  } catch (error) {
    const status = getResponseStatus(error);
    if (!projectId || (status !== 403 && status !== 404)) {
      throw error;
    }
    return dataService.getProjectFile(projectId, fileId);
  }
}

export const useFileDownload = (
  userId?: string,
  file_id?: string,
  options: FileDownloadOptions = {},
): QueryObserverResult<string> => {
  const queryClient = useQueryClient();
  return useQuery(
    [
      QueryKeys.fileDownload,
      file_id,
      options.source ?? '',
      options.direct ?? true,
      options.purpose ?? 'download',
      ...(options.projectId ? [options.projectId] : []),
    ],
    async () => {
      if (!userId || !file_id) {
        console.warn('No user ID provided for file download');
        return;
      }
      if ((options.direct ?? true) && isDirectDownloadSource(options.source)) {
        try {
          const directDownload = await dataService.getFileDownloadURL(userId, file_id);
          if (directDownload.url) {
            return directDownload.url;
          }
        } catch {
          // Fall back to the legacy proxied download for direct URL failures.
        }
      }

      const response = await fetchFile(userId, file_id, options.projectId);
      const blob = response.data;
      const downloadURL = window.URL.createObjectURL(blob);
      try {
        const metadata: t.TFile | undefined = JSON.parse(
          decodeURIComponent(response.headers['x-file-metadata']),
        );
        if (!metadata) {
          console.warn('No metadata found for file download', response.headers);
          return downloadURL;
        }

        registerDownloadFilename(
          downloadURL,
          getDownloadFilename(metadata.filename, metadata.file_id, metadata.source, metadata.type),
        );
        addFileToCache(queryClient, metadata);
      } catch (e) {
        console.error('Error parsing file metadata, skipped updating file query cache', e);
      }

      return downloadURL;
    },
    {
      enabled: false,
      retry: false,
    },
  );
};

/**
 * Blob download for a snapshotted file served through a shared link. Authorized
 * by shared-link view permission (public/ACL) rather than the owner's file ACL.
 * Idle by default; call `refetch` to download.
 */
export const useSharedFileDownload = (
  shareId?: string,
  file_id?: string,
  purpose: 'download' | 'preview' = 'download',
  projectId?: string,
): QueryObserverResult<string> => {
  return useQuery(
    [QueryKeys.fileDownload, 'share', shareId ?? '', file_id ?? '', purpose],
    async () => {
      if (!shareId || !file_id) {
        return;
      }
      const response = await dataService.getSharedFileDownload(shareId, file_id, projectId);
      return window.URL.createObjectURL(response.data);
    },
    {
      enabled: false,
      retry: false,
    },
  );
};

/** Preview consumers share immutable bytes, never a revocable download URL. `projectId` is the
 *  project that opens the file: its own file, or with `shareId` one of a chat shared with it. */
export const useFilePreviewBlob = (
  userId?: string,
  fileId?: string,
  shareId?: string,
  projectId?: string | null,
): QueryObserverResult<Blob> =>
  useQuery(
    [
      QueryKeys.fileDownload,
      'previewBlob',
      shareId ? 'share' : 'owner',
      shareId ?? userId,
      fileId,
      projectId,
    ],
    async () => {
      if (!fileId || (!shareId && !userId)) {
        throw new Error('Preview identity unavailable');
      }
      const response = shareId
        ? await dataService.getSharedFileDownload(shareId, fileId, projectId ?? undefined)
        : await fetchFile(userId ?? '', fileId, projectId);
      return response.data;
    },
    { enabled: false, retry: false, cacheTime: 0 },
  );

export const useCodeOutputDownload = (url = ''): QueryObserverResult<string> => {
  return useQuery(
    [QueryKeys.fileDownload, url],
    async () => {
      if (!url) {
        console.warn('No user ID provided for file download');
        return;
      }
      const response = await dataService.getCodeOutputDownload(url);
      const blob = response.data;
      const downloadURL = window.URL.createObjectURL(blob);
      return downloadURL;
    },
    {
      enabled: false,
      retry: false,
    },
  );
};

/* Stop on terminal success or after 5 consecutive errors. The cap is
 * tracked in a module-level Map keyed by file_id because React Query
 * v4 resets `state.fetchFailureCount` to 0 on every fetch dispatch
 * (the `'fetch'` action in the reducer), so it can't be used to count
 * errors *across* polls. */
export const PREVIEW_MAX_CONSECUTIVE_ERRORS = 5;
const consecutivePreviewErrors = new Map<string, number>();

export const fetchFilePreview = async (fileId: string): Promise<t.TFilePreview> => {
  try {
    const data = await dataService.getFilePreview(fileId);
    consecutivePreviewErrors.delete(fileId);
    return data;
  } catch (err) {
    consecutivePreviewErrors.set(fileId, (consecutivePreviewErrors.get(fileId) ?? 0) + 1);
    throw err;
  }
};

/** Preview fetch for a file of a shared chat, opened by its link or its project. */
export const fetchSharedFilePreview = async (
  shareId: string,
  fileId: string,
  projectId?: string,
): Promise<t.TFilePreview> => {
  try {
    const data = await dataService.getSharedFilePreview(shareId, fileId, projectId);
    consecutivePreviewErrors.delete(fileId);
    return data;
  } catch (err) {
    consecutivePreviewErrors.set(fileId, (consecutivePreviewErrors.get(fileId) ?? 0) + 1);
    throw err;
  }
};

export const previewRefetchInterval = (
  data: t.TFilePreview | undefined,
  query: { queryKey: readonly unknown[] },
): number | false => {
  const fileId = String(query.queryKey[1] ?? '');
  if (data?.status === 'ready' || data?.status === 'failed') {
    consecutivePreviewErrors.delete(fileId);
    return false;
  }
  if ((consecutivePreviewErrors.get(fileId) ?? 0) >= PREVIEW_MAX_CONSECUTIVE_ERRORS) {
    consecutivePreviewErrors.delete(fileId);
    return false;
  }
  return 2500;
};

/** Test-only: clear the consecutive-error counter. */
export const _resetPreviewErrorCounter = (fileId?: string): void => {
  if (fileId) consecutivePreviewErrors.delete(fileId);
  else consecutivePreviewErrors.clear();
};

/** Unsupported originals need an access check only. Never fetch the whole download to test it. */
async function checkFileAccess(
  fileId: string,
  shareId?: string,
  projectId?: string,
): Promise<t.TFilePreview> {
  if (shareId) {
    return dataService.getSharedFilePreview(shareId, fileId, projectId);
  }
  try {
    return await dataService.getFilePreview(fileId);
  } catch (error) {
    const status = getResponseStatus(error);
    if (!projectId || (status !== 403 && status !== 404)) {
      throw error;
    }
    const files = await dataService.getProjectFiles(projectId);
    if (!files.some((file) => file.file_id === fileId && file.availability === 'ready')) {
      throw error;
    }
    return { file_id: fileId, status: 'ready' };
  }
}

/**
 * Poll the lifecycle of an inline file preview while background HTML
 * extraction runs.
 *
 * Caller wires `enabled` to `attachment.status === 'pending'` so the
 * query is dormant for terminal-status records. Once enabled, React
 * Query's `refetchInterval` runs at 2.5s; see `previewRefetchInterval`
 * for the auto-stop rules. Idle by default.
 *
 * Cache key: `[QueryKeys.filePreview, file_id]`. Sibling components
 * watching the same `file_id` get a single shared poller.
 */
export const useFilePreview = (
  file_id: string | undefined,
  config?: UseQueryOptions<t.TFilePreview, unknown, t.TFilePreview> & { accessOnly?: boolean },
  shareId?: string,
  projectId?: string,
): QueryObserverResult<t.TFilePreview, unknown> => {
  const { accessOnly, ...options } = config ?? {};
  const key = shareId
    ? [QueryKeys.filePreview, file_id, shareId]
    : [QueryKeys.filePreview, file_id];
  return useQuery<t.TFilePreview, unknown, t.TFilePreview>(
    accessOnly ? [QueryKeys.filePreview, file_id, 'availability', shareId, projectId] : key,
    () => {
      if (accessOnly) {
        return checkFileAccess(file_id ?? '', shareId, projectId);
      }
      return shareId
        ? fetchSharedFilePreview(shareId, file_id ?? '', projectId)
        : fetchFilePreview(file_id ?? '');
    },
    {
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      /* Note: `refetchOnMount` left at the React Query default (`true`)
       * so a freshly-mounted observer with stale cached data refetches.
       * Cross-turn filename reuse keeps the same `file_id`; the cache
       * may hold a prior turn's `'ready'` payload. `useAttachmentHandler`
       * removes the entry on every new attachment for safety, but this
       * default is the second line of defense — without it, an observer
       * that mounts before the handler runs would read the stale cache
       * and `refetchInterval` would never start polling. (Codex P1
       * round-3 review on PR #12957.) */
      retry: false,
      refetchInterval: accessOnly ? false : previewRefetchInterval,
      ...options,
      enabled: !!file_id && (config?.enabled ?? true),
    },
  );
};
