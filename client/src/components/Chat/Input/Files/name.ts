import { FileContext, getDocumentFileExtension } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';

export function displayName(
  file: Pick<TFile, 'filename' | 'originalName' | 'file_id' | 'context' | 'type'>,
  unnamed: string,
): string {
  if (file.originalName?.trim()) return file.originalName;
  const prefix = file.file_id + '-';
  if (
    file.context === FileContext.image_generation &&
    file.file_id &&
    file.filename?.startsWith(prefix) &&
    file.filename.length > prefix.length
  ) {
    return file.filename.slice(prefix.length);
  }
  if (file.filename?.trim()) return file.filename;
  const extension = getDocumentFileExtension(file.type) ?? imageExtensions[file.type];
  return unnamed + (extension ?? '');
}

const imageExtensions: Partial<Record<string, string>> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
