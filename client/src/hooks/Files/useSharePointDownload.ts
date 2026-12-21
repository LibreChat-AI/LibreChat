import { useCallback } from 'react';
import { useToastContext } from '@librechat/client';
import type { SharePointFile } from '~/data-provider/Files';
import { useSharePointBatchDownload } from '~/data-provider/Files';
import useLocalize from '~/hooks/useLocalize';

interface UseSharePointDownloadReturn {
  /** Downloads the files, handing each to `onFile` as it settles (`null` when it failed), and
   * resolves with the ones that arrived. Failures end in one toast naming what was not added. */
  downloadSharePointFiles: (
    files: SharePointFile[],
    onFile?: (file: SharePointFile, downloaded: File | null) => void,
  ) => Promise<File[]>;
}

export default function useSharePointDownload(): UseSharePointDownloadReturn {
  const { showToast } = useToastContext();
  const localize = useLocalize();
  const batchDownloadMutation = useSharePointBatchDownload();

  const downloadSharePointFiles = useCallback(
    async (
      files: SharePointFile[],
      onFile?: (file: SharePointFile, downloaded: File | null) => void,
    ): Promise<File[]> => {
      if (files.length === 0) {
        return [];
      }
      const failed: string[] = [];
      const report = (file: SharePointFile, downloaded: File | null) => {
        if (downloaded == null) {
          failed.push(file.name);
        }
        onFile?.(file, downloaded);
      };
      let downloaded: File[];
      try {
        downloaded = await batchDownloadMutation.mutateAsync({ files, onFile: report });
      } catch (error) {
        showToast({
          message: localize('com_files_sharepoint_failed_count', { 0: files.length }),
          status: 'error',
        });
        throw error;
      }
      if (failed.length > 0) {
        showToast({
          message:
            failed.length === 1
              ? localize('com_files_sharepoint_failed', { 0: failed[0] })
              : localize('com_files_sharepoint_failed_count', { 0: failed.length }),
          status: 'error',
        });
      }
      return downloaded;
    },
    [showToast, localize, batchDownloadMutation],
  );

  return { downloadSharePointFiles };
}
