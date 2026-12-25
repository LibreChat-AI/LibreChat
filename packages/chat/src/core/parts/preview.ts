import { FileSources } from 'librechat-data-provider';
import type { TFile } from 'librechat-data-provider';

type PreviewKind = 'pdf' | 'text' | false;

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'csv',
  'json',
  'xml',
  'yaml',
  'yml',
  'html',
  'css',
  'js',
  'ts',
  'jsx',
  'tsx',
  'py',
  'rb',
  'java',
  'c',
  'cpp',
  'h',
  'go',
  'rs',
  'sh',
  'sql',
  'log',
]);

export function getFileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
}

export function shouldUseSharedFileDownload(shareId?: string, fileId?: string): boolean {
  return !!shareId && !!fileId;
}

export function shouldUseExtractedTextPreview(deliveryPath?: TFile['llmDeliveryPath']): boolean {
  return deliveryPath === 'text';
}

export function isExtractedTextPreviewLoading(
  status: 'pending' | 'ready' | 'failed' | undefined,
  isInitialLoading: boolean,
  isError: boolean,
): boolean {
  return !isError && (isInitialLoading || status === 'pending');
}

/** Matches `xml`, `xml-*` (such as `xml-dtd`), and `*+xml` structured subtypes.
 *  OOXML types (`vnd.openxmlformats-officedocument.*`) contain "xml" too, but are ZIP archives. */
const XML_SUBTYPE = /^(?:xml(?:-\S+)?|[^+\s]\S*\+xml)$/i;

export function isXmlMime(mime: string): boolean {
  const [mediaType] = mime.split(';', 1);
  const parts = mediaType.split('/');
  if (parts.length !== 2) {
    return false;
  }
  const type = parts[0].trim();
  const subtype = parts[1].trim();
  return type.length > 0 && !/\s/.test(type) && XML_SUBTYPE.test(subtype);
}

function getPreviewKindByMime(mime?: string): PreviewKind {
  if (!mime) {
    return false;
  }
  const normalized = mime.trim().toLowerCase();
  if (normalized.includes('pdf')) {
    return 'pdf';
  }
  if (
    normalized.startsWith('text/') ||
    normalized.includes('json') ||
    isXmlMime(normalized) ||
    normalized.includes('javascript') ||
    normalized.includes('typescript') ||
    normalized.includes('yaml') ||
    normalized.includes('csv')
  ) {
    return 'text';
  }
  return false;
}

function getPreviewKindByExtension(filename: string): PreviewKind {
  const extension = getFileExtension(filename);
  if (extension === 'pdf') {
    return 'pdf';
  }
  return TEXT_EXTENSIONS.has(extension) ? 'text' : false;
}

export function getPreviewKind(
  fileName: string,
  fileType?: string,
  fileSource?: string,
): PreviewKind {
  if (fileSource === FileSources.text) {
    return 'text';
  }
  return getPreviewKindByMime(fileType) || getPreviewKindByExtension(fileName);
}
