import { useCallback } from 'react';
import type { EModelEndpoint } from 'librechat-data-provider';
import type { SharePointFile } from '~/data-provider/Files/sharepoint';
import type { FileHandlingState } from './useFileHandling';
import { GENERIC_MIME_TYPE, resolveSharePointContentType } from '~/data-provider/Files/sharepoint';
import useFileHandling, { useFileHandlingNoChatContext } from './useFileHandling';
import useSharePointDownload from './useSharePointDownload';

interface UseSharePointFileHandlingProps {
  fileSetter?: any;
  toolResource?: string;
  fileFilter?: (file: File) => boolean;
  additionalMetadata?: Record<string, string | undefined>;
  endpointOverride?: EModelEndpoint | string;
  endpointTypeOverride?: EModelEndpoint | string;
}

interface UseSharePointFileHandlingReturn {
  handleSharePointFiles: (files: SharePointFile[]) => Promise<void>;
}

type FileHandling = Pick<
  ReturnType<typeof useFileHandling>,
  'holdFiles' | 'captureUploadLifecycle'
>;

/** The type the download will settle on, so the chip keeps its icon; an image's chip is a plain
 * tile until its bytes arrive and it can show a thumbnail. */
const heldType = (name: string) => {
  const type = resolveSharePointContentType(null, name);
  return type.startsWith('image/') ? GENERIC_MIME_TYPE : type;
};

/**
 * Picked files show as chips at once, held until their download lands, then each uploads under
 * its own chip. A chip removed meanwhile drops its file when it arrives; a failed download takes
 * its chip away, and the download hook reports the failures in one toast. Resolves once every
 * file that arrived has been handed to the upload.
 */
function useHandleSharePointFiles(
  { holdFiles, captureUploadLifecycle }: FileHandling,
  toolResource?: string,
) {
  const { downloadSharePointFiles } = useSharePointDownload();

  const handleSharePointFiles = useCallback(
    async (sharePointFiles: SharePointFile[]) => {
      const lifecycle = captureUploadLifecycle(toolResource);
      const held = holdFiles(
        sharePointFiles.map((file) => ({
          filename: file.name,
          type: heldType(file.name),
          size: file.size,
        })),
      );
      const holds = new Map(sharePointFiles.map((file, index) => [file, held[index]]));
      const uploads: Promise<boolean>[] = [];
      const settle = (file: SharePointFile, downloaded: File | null) => {
        const hold = holds.get(file);
        holds.delete(file);
        if (downloaded == null) {
          hold?.drop();
          return;
        }
        if (hold) {
          uploads.push(hold.attach(downloaded, toolResource, lifecycle));
        }
      };
      try {
        await downloadSharePointFiles(sharePointFiles, settle);
      } catch (error) {
        console.error('SharePoint file handling error:', error);
      } finally {
        for (const hold of holds.values()) {
          hold.drop();
        }
      }
      for (const result of await Promise.allSettled(uploads)) {
        if (result.status === 'rejected') {
          console.error('SharePoint file upload failed:', result.reason);
        }
      }
    },
    [downloadSharePointFiles, holdFiles, captureUploadLifecycle, toolResource],
  );

  return { handleSharePointFiles };
}

export default function useSharePointFileHandling(
  props?: UseSharePointFileHandlingProps,
): UseSharePointFileHandlingReturn {
  return useHandleSharePointFiles(useFileHandling(props), props?.toolResource);
}

export function useSharePointFileHandlingNoChatContext(
  props: UseSharePointFileHandlingProps | undefined,
  fileState: FileHandlingState,
): UseSharePointFileHandlingReturn {
  return useHandleSharePointFiles(
    useFileHandlingNoChatContext(props, fileState),
    props?.toolResource,
  );
}
