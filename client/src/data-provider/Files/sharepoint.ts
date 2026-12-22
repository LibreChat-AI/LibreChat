import { useMutation } from '@tanstack/react-query';
import { dataService, getClientLimit, inferMimeType } from 'librechat-data-provider';
import type { UseMutationResult } from '@tanstack/react-query';

export interface SharePointFile {
  id: string;
  name: string;
  size: number;
  webUrl: string;
  driveId: string;
  itemId: string;
}

export interface SharePointBatchProgress {
  completed: number;
  total: number;
  currentFile?: string;
  failed: string[];
}

export const useSharePointBatchDownload = (): UseMutationResult<
  File[],
  unknown,
  {
    files: SharePointFile[];
    onProgress?: (progress: SharePointBatchProgress) => void;
    /** Each file as soon as its download settles: its bytes, or `null` when it failed. */
    onFile?: (file: SharePointFile, downloaded: File | null) => void;
  },
  unknown
> => {
  return useMutation({
    mutationFn: async ({ files, onProgress, onFile }) => {
      const downloadedFiles: File[] = [];
      const failed: string[] = [];
      let completed = 0;

      const concurrencyLimit = 3;
      const chunks: SharePointFile[][] = [];
      for (let i = 0; i < files.length; i += concurrencyLimit) {
        chunks.push(files.slice(i, i + concurrencyLimit));
      }

      for (const chunk of chunks) {
        const chunkPromises = chunk.map(async (file) => {
          try {
            const controller = new AbortController();
            const abortTimer = setTimeout(() => controller.abort(), getClientLimit('sharepointMs'));
            let response: Response;
            let blob: Blob;
            try {
              response = await dataService.downloadSharePointFile(
                file.driveId,
                file.itemId,
                controller.signal,
              );

              if (!response.ok || response.headers.get('content-disposition') !== 'attachment') {
                throw new Error(`SharePoint download failed (HTTP ${response.status})`);
              }

              blob = await response.blob();
            } finally {
              clearTimeout(abortTimer);
            }
            const contentType = resolveSharePointContentType(
              response.headers.get('x-sharepoint-content-type'),
              file.name,
            );

            const downloadedFile = new File([blob], file.name, {
              type: contentType,
              lastModified: Date.now(),
            });

            completed++;
            onProgress?.({
              completed,
              total: files.length,
              currentFile: file.name,
              failed,
            });
            onFile?.(file, downloadedFile);

            return downloadedFile;
          } catch (error) {
            console.error('SharePoint file download failed');
            failed.push(file.name);
            completed++;
            onProgress?.({
              completed,
              total: files.length,
              currentFile: `Error: ${file.name}`,
              failed,
            });
            onFile?.(file, null);
            throw error;
          }
        });

        const chunkResults = await Promise.allSettled(chunkPromises);

        chunkResults.forEach((result) => {
          if (result.status === 'fulfilled') {
            downloadedFiles.push(result.value);
          }
        });
      }

      if (failed.length > 0) {
        console.warn(`Failed to download ${failed.length} files`);
      }

      return downloadedFiles;
    },
    retry: 1,
  });
};

export const GENERIC_MIME_TYPE = 'application/octet-stream';

const MIME_TYPES: Readonly<Record<string, string>> = {
  // Documents
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroenabled.12',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
  txt: 'text/plain',
  csv: 'text/csv',

  // Images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  webp: 'image/webp',

  // Archives
  zip: 'application/zip',
  rar: 'application/x-rar-compressed',

  // Media
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

export function resolveSharePointContentType(
  headerContentType: string | null | undefined,
  fileName: string,
): string {
  const header = headerContentType?.split(';')[0].trim().toLowerCase() ?? '';
  if (header && header !== GENERIC_MIME_TYPE) {
    return inferMimeType(fileName, header);
  }
  const byName = getMimeTypeFromFileName(fileName);
  if (byName !== GENERIC_MIME_TYPE) {
    return byName;
  }
  return inferMimeType(fileName, '') || GENERIC_MIME_TYPE;
}

export function getMimeTypeFromFileName(fileName: string): string {
  const name = (fileName ?? '').split(/[\\/]/).pop() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return GENERIC_MIME_TYPE;
  }
  const extension = name.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, extension)
    ? MIME_TYPES[extension]
    : GENERIC_MIME_TYPE;
}
