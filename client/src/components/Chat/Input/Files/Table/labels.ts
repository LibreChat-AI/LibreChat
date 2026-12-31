import {
  FileContext,
  FileSources,
  EToolResources,
  hasToolResourceProvisioning,
} from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';

const contexts: Partial<Record<string, TranslationKeys>> = {
  [FileContext.agents]: 'com_ui_agents',
  [FileContext.skill_file]: 'com_ui_skills',
  [FileContext.avatar]: 'com_ui_avatar',
  [FileContext.unknown]: 'com_ui_unknown',
  [FileContext.image_generation]: 'com_ui_image_gen',
  [FileContext.viewed_image]: 'com_files_viewed_image',
  [FileContext.message_attachment]: 'com_ui_attachment',
  [FileContext.run_artifact]: 'com_ui_published_file',
  [FileContext.execute_code]: 'com_files_code_workspace',
  [FileContext.execute_code_snapshot]: 'com_files_code_snapshot',
};

const sources: Record<FileSources, TranslationKeys> = {
  [FileSources.local]: 'com_files_storage_server',
  [FileSources.firebase]: 'com_files_storage_firebase',
  [FileSources.azure_blob]: 'com_files_storage_blob',
  [FileSources.azure]: 'com_ui_azure',
  [FileSources.openai]: 'com_ui_openai',
  [FileSources.s3]: 'com_files_storage_s3',
  [FileSources.cloudfront]: 'com_files_storage_cloudfront',
  [FileSources.vectordb]: 'com_files_storage_index',
  [FileSources.execute_code]: 'com_files_storage_code',
  [FileSources.mistral_ocr]: 'com_files_storage_mistral',
  [FileSources.azure_mistral_ocr]: 'com_files_storage_azure_ocr',
  [FileSources.vertexai_mistral_ocr]: 'com_files_storage_vertex_ocr',
  [FileSources.text]: 'com_ui_file_attached_as_text',
  [FileSources.document_parser]: 'com_files_storage_parser',
};

/** Unmapped and missing values share one localized filter option. */
export function fileLabel(group: 'source' | 'context', value?: string | null): TranslationKeys {
  const labels: Partial<Record<string, TranslationKeys>> = group === 'source' ? sources : contexts;
  return value && Object.hasOwn(labels, value)
    ? (labels[value] ?? 'com_ui_unknown')
    : 'com_ui_unknown';
}

/** Normalizes a raw source/context value to the canonical filter value expected by GET /api/files. */
export function fileFilterValue(group: 'source' | 'context', value?: string | null): string {
  const labels: Partial<Record<string, TranslationKeys>> = group === 'source' ? sources : contexts;
  if (value && Object.hasOwn(labels, value)) {
    return value;
  }
  return group === 'context' ? FileContext.unknown : 'unknown';
}

/**
 * Whether File Search already holds a copy of this file. A record with no `embedded` field
 * was never indexed: the server omits the field on every upload it does not index, so its
 * absence is not treated as unknown. "Not indexed" does not mean File Search can never read
 * the file, since an agent can index it the first time it searches.
 */
export function indexState(file: TFile): { indexed: boolean; label: TranslationKeys } {
  const indexed = hasToolResourceProvisioning(file, EToolResources.file_search);
  return { indexed, label: indexed ? 'com_files_indexed' : 'com_files_not_indexed' };
}
