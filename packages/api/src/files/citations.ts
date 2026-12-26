import { logger } from '@librechat/data-schemas';
import { FileSources } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import { getSafeErrorMetadata } from '../utils/errors';

export interface FileCitationSource {
  fileId: string;
  relevance: number;
}

export interface FileCitationSelectionConfig {
  maxCitations?: number;
  maxCitationsPerFile?: number;
  minRelevanceScore?: number;
}

export function applyCitationLimits<TSource extends FileCitationSource>(
  sources: readonly TSource[],
  maxCitations: number,
  maxCitationsPerFile: number,
): TSource[] {
  const byFile = new Map<string, TSource[]>();
  for (const source of sources) {
    const fileSources = byFile.get(source.fileId) ?? [];
    fileSources.push(source);
    byFile.set(source.fileId, fileSources);
  }

  const representatives: TSource[] = [];
  for (const fileSources of byFile.values()) {
    representatives.push(
      ...fileSources.sort((a, b) => b.relevance - a.relevance).slice(0, maxCitationsPerFile),
    );
  }

  return representatives.sort((a, b) => b.relevance - a.relevance).slice(0, maxCitations);
}

/** Selects the passages shared by model anchors and browser citation attachments. */
export function selectFileCitationSources<TSource extends FileCitationSource>(
  sources: readonly TSource[] | null | undefined,
  config?: FileCitationSelectionConfig,
): TSource[] {
  return applyCitationLimits(
    (sources ?? []).filter((source) => source.relevance >= (config?.minRelevanceScore ?? 0.45)),
    config?.maxCitations ?? 30,
    config?.maxCitationsPerFile ?? 5,
  );
}

type CitationFile = Pick<TFile, 'file_id' | 'filename' | 'source' | 'type' | 'bytes'>;

type GetFiles = (
  filter: { file_id: { $in: string[] } },
  sort: null,
  projection: Record<string, 0 | 1>,
) => Promise<CitationFile[] | null>;

type EnrichedCitation<T> = Omit<T, 'fileName' | 'metadata'> & {
  fileName: string;
  metadata: {
    storageType: FileSources;
    fileType: string | undefined;
    fileBytes: number | undefined;
  };
};

/** Keep selected passages in order even when file metadata is unavailable. */
export async function enrichFileCitations<
  TSource extends FileCitationSource & { fileName?: string; metadata?: object },
>(
  sources: readonly TSource[],
  config: { fileStrategy?: FileSources } | undefined,
  getFiles: GetFiles,
): Promise<EnrichedCitation<TSource>[]> {
  const ids = [...new Set(sources.map((source) => source.fileId))];
  const byId = new Map<string, CitationFile>();
  try {
    const files = await getFiles({ file_id: { $in: ids } }, null, {
      file_id: 1,
      filename: 1,
      source: 1,
      type: 1,
      bytes: 1,
      _id: 0,
    });
    for (const file of files ?? []) {
      byId.set(file.file_id, file);
    }
  } catch (error) {
    logger.error('[enrichFileCitations] File metadata lookup failed', getSafeErrorMetadata(error));
  }

  return sources.map((source) => {
    const file = byId.get(source.fileId);
    return {
      ...source,
      fileName: file?.filename || source.fileName || 'Unknown File',
      metadata: {
        ...source.metadata,
        storageType: file?.source || config?.fileStrategy || FileSources.local,
        fileType: file?.type || undefined,
        fileBytes: file?.bytes || undefined,
      },
    };
  });
}
