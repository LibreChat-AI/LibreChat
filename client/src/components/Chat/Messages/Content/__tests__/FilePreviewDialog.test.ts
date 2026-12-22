import { FileSources } from 'librechat-data-provider';
import {
  getPreviewKind,
  isExtractedTextPreviewLoading,
  shouldUseExtractedTextPreview,
  shouldUseSharedFileDownload,
} from '@librechat/chat';
import { getDownloadFilename } from '~/utils/downloadFile';
import { getDisplayType } from '../FilePreviewDialog';

describe('FilePreviewDialog text-source behavior', () => {
  it('previews extracted PDF content as text', () => {
    expect(getPreviewKind('report.pdf', 'application/pdf', FileSources.text)).toBe('text');
  });

  it('downloads extracted content with a text extension', () => {
    expect(getDownloadFilename('report.pdf', 'file-1', FileSources.text)).toBe('report.pdf.txt');
    expect(getDownloadFilename('notes.txt', 'file-2', FileSources.text)).toBe('notes.txt');
  });

  it('preserves the original behavior for stored files', () => {
    expect(getPreviewKind('report.pdf', 'application/pdf', FileSources.local)).toBe('pdf');
    expect(getDownloadFilename('report.pdf', 'file-3', FileSources.local)).toBe('report.pdf');
  });

  it('does not preview OOXML office files as text', () => {
    const ooxml = 'application/vnd.openxmlformats-officedocument';
    expect(getPreviewKind('deck.pptx', `${ooxml}.presentationml.presentation`)).toBe(false);
    expect(getPreviewKind('report.docx', `${ooxml}.wordprocessingml.document`)).toBe(false);
    expect(getPreviewKind('book.xlsx', `${ooxml}.spreadsheetml.sheet`)).toBe(false);
  });

  it('previews XML media types as text', () => {
    expect(getPreviewKind('feed', 'application/xml')).toBe('text');
    expect(getPreviewKind('feed', 'application/xml; charset=utf-8')).toBe('text');
    expect(getPreviewKind('feed', 'application/atom+xml')).toBe('text');
    expect(getPreviewKind('logo', 'image/svg+xml')).toBe('text');
    expect(getPreviewKind('schema', 'application/xml-dtd')).toBe('text');
  });

  it('uses stored extracted text when the delivery path is text', () => {
    expect(shouldUseExtractedTextPreview('text')).toBe(true);
    expect(shouldUseExtractedTextPreview('provider')).toBe(false);
    expect(shouldUseExtractedTextPreview(undefined)).toBe(false);
  });

  it('stops showing a pending preview as loading when polling fails', () => {
    expect(isExtractedTextPreviewLoading('pending', false, true)).toBe(false);
    expect(isExtractedTextPreviewLoading('pending', false, false)).toBe(true);
  });

  it('routes any identified file through the share boundary in a shared view', () => {
    expect(shouldUseSharedFileDownload('share-1', 'file-1')).toBe(true);
    expect(shouldUseSharedFileDownload('share-1', undefined)).toBe(false);
    expect(shouldUseSharedFileDownload(undefined, 'file-1')).toBe(false);
  });

  it('classifies OOXML spreadsheets and presentations before generic document MIME substrings', () => {
    const ooxml = 'application/vnd.openxmlformats-officedocument';
    const localize = ((key: string) => key) as Parameters<typeof getDisplayType>[0];
    expect(getDisplayType(localize, `${ooxml}.spreadsheetml.sheet`, 'matrix.xlsx')).toBe(
      'com_ui_file_type_spreadsheet',
    );
    expect(getDisplayType(localize, `${ooxml}.presentationml.presentation`, 'deck.pptx')).toBe(
      'com_ui_file_type_presentation',
    );
    expect(getDisplayType(localize, `${ooxml}.wordprocessingml.document`, 'brief.docx')).toBe(
      'com_ui_file_type_document',
    );
  });
});
