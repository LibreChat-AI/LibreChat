import type { TFile } from 'librechat-data-provider';
import { sanitizeAzureFile } from '~/cdn/response';

type Metadata = Record<string, unknown> & Partial<Pick<TFile, 'source' | 'filepath'>>;
type StoredFile = object & { toObject?: () => object };

/**
 * Security allowlist: excludes internal ids, owner and tenant identifiers, and extracted text.
 * `filepath` stays included because cached records need it for previews and deletes.
 */
const METADATA_FIELDS = new Set([
  'conversationId',
  'message',
  'file_id',
  'temp_file_id',
  'bytes',
  'model',
  'embedded',
  'filename',
  'filepath',
  'storageKey',
  'storageRegion',
  'object',
  'type',
  'usage',
  'context',
  'source',
  'filterSource',
  'width',
  'height',
  'expiresAt',
  'preview',
  'textFormat',
  'status',
  'previewError',
  'createdAt',
  'updatedAt',
]);

/**
 * The file record a download response carries. The client caches it, so a private image's link has
 * to be the one a browser can load.
 */
export function getDownloadFileMetadata(file: StoredFile): Metadata {
  const record = typeof file.toObject === 'function' ? file.toObject() : file;
  const metadata: Metadata = Object.fromEntries(
    Object.entries(record).filter(
      ([key, value]) => METADATA_FIELDS.has(key) && value !== undefined,
    ),
  );
  return sanitizeAzureFile(metadata);
}
