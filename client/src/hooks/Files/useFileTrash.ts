import { useMutation, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { FileListPage, FileTrashResult, TFile, TrashPage } from 'librechat-data-provider';
import type { InfiniteData } from '@tanstack/react-query';

export default function useFileTrash(action: 'trashFile' | 'restoreFile' | 'purgeFile') {
  const client = useQueryClient();
  return useMutation({
    mutationKey: [MutationKeys[action]],
    mutationFn: async (ids: string[]): Promise<FileTrashResult> => {
      if (action === 'purgeFile') {
        await dataService.purgeFile(ids[0]);
        return { changed: [ids[0]], failed: [] };
      }
      const perform =
        action === 'trashFile' ? dataService.moveFilesToTrash : dataService.restoreTrashedFiles;
      const result: FileTrashResult = { changed: [], failed: [] };
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        try {
          const response = await perform(batch);
          result.changed.push(...response.changed);
          result.failed.push(...response.failed);
          if (response.lockedFiles) {
            result.lockedFiles = [...(result.lockedFiles ?? []), ...response.lockedFiles];
          }
        } catch {
          result.failed.push(...batch);
        }
      }
      return result;
    },
    onSuccess: ({ changed }) => {
      if (!changed.length) return;
      const excluded = new Set(changed);
      if (action === 'trashFile') {
        client.setQueriesData<TFile[]>([QueryKeys.files], (files) =>
          Array.isArray(files) ? files.filter((file) => !excluded.has(file.file_id)) : files,
        );
        client.setQueriesData<InfiniteData<FileListPage>>([QueryKeys.filesPage], (data) => {
          if (!data?.pages) return data;
          let removedCount = 0;
          const pages = data.pages.map((page) => {
            const nextFiles = page.files.filter((file) => !excluded.has(file.file_id));
            removedCount += page.files.length - nextFiles.length;
            return { ...page, files: nextFiles };
          });
          if (removedCount > 0 && pages[0]?.total != null) {
            pages[0] = { ...pages[0], total: Math.max(0, pages[0].total - removedCount) };
          }
          return { ...data, pages };
        });
      } else {
        client.setQueryData<InfiniteData<TrashPage>>([QueryKeys.trashedFiles], (data) => {
          if (!data?.pages) return data;
          let removedCount = 0;
          const pages = data.pages.map((page) => {
            const nextFiles = page.files.filter((file) => !excluded.has(file.file_id));
            removedCount += page.files.length - nextFiles.length;
            return { ...page, files: nextFiles };
          });
          if (removedCount > 0 && pages[0]?.total != null) {
            pages[0] = { ...pages[0], total: Math.max(0, pages[0].total - removedCount) };
          }
          return { ...data, pages };
        });
      }
    },
    onSettled: () => {
      // Restoring remains available as soon as the server acknowledges the move,
      // including while slower conversation and preview queries are refreshing.
      void Promise.all(
        [
          QueryKeys.files,
          QueryKeys.filesPage,
          QueryKeys.fileCatalog,
          QueryKeys.trashedFiles,
          QueryKeys.messages,
          QueryKeys.projectFiles,
          QueryKeys.projectAvailableFiles,
          QueryKeys.filePreview,
          QueryKeys.fileDownload,
          'agentFiles',
        ].map((key) => client.invalidateQueries({ queryKey: [key] })),
      );
    },
  });
}
