import { useSetAtom } from 'jotai';
import { filesFamily } from '@librechat/chat/react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { TFile } from 'librechat-data-provider';
import type { CaptureAttachments, RestoreAttachments } from './useDraftUndo';
import { deletePreview, removeTabAttachmentPresence } from '~/utils';
import { clearUploadRecovery } from './useFileHandling';
import useSetFilesToDelete from './useSetFilesToDelete';
import useFileTrash from './useFileTrash';
export type OnTrashed = (ids: string[], reattach?: RestoreAttachments) => void;

export default function useDeleteFilesFromTable(
  onTrashed?: OnTrashed,
  capture?: CaptureAttachments,
) {
  const queryClient = useQueryClient();
  const setFiles = useSetAtom(filesFamily(0));
  const setFilesToDelete = useSetFilesToDelete();
  const mutation = useFileTrash('trashFile');

  async function deleteFiles(files: TFile[]) {
    const reattach = capture?.(files);
    let failed: Set<string>;
    try {
      const result = await mutation.mutateAsync(files.map((file) => file.file_id));
      failed = new Set(result.failed);
      if (result.changed.length) onTrashed?.(result.changed, reattach);
    } catch {
      failed = new Set(files.map((file) => file.file_id));
    }
    const removed = files
      .filter((file) => !failed.has(file.file_id))
      .flatMap((file) => (file.temp_file_id ? [file.file_id, file.temp_file_id] : [file.file_id]));
    if (removed.length) {
      for (const id of removed) {
        clearUploadRecovery(id);
        deletePreview(id);
      }
      removeTabAttachmentPresence(removed, 0);
      setFiles((current) => {
        const updated = new Map(current);
        for (const id of removed) {
          updated.delete(id);
        }
        setFilesToDelete(Object.fromEntries(updated));
        return updated;
      });
    }
    if (failed.size) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [QueryKeys.files], exact: true }),
        queryClient.invalidateQueries({ queryKey: [QueryKeys.filesPage] }),
      ]);
    }
    return failed;
  }

  return { deleteFiles, lockedFiles: mutation.data?.lockedFiles };
}
