import { useMutation, useQueryClient } from '@tanstack/react-query';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import type { FilePage, FileTrashResult, TFile, TrashedFile } from 'librechat-data-provider';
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
          files?.filter((file) => !excluded.has(file.file_id)),
        );
      } else {
        client.setQueryData<InfiniteData<FilePage<TrashedFile>>>(
          [QueryKeys.trashedFiles],
          (data) =>
            data && {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                files: page.files.filter((file) => !excluded.has(file.file_id)),
              })),
            },
        );
      }
    },
    onSettled: () => {
      // Restoring remains available as soon as the server acknowledges the move,
      // including while slower conversation and preview queries are refreshing.
      void Promise.all(
        [
          QueryKeys.files,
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
