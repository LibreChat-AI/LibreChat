import { FileSources } from 'librechat-data-provider';
import { getPreviewKind, isXmlMime } from '../preview';

describe('isXmlMime', () => {
  it('matches xml, xml-*, and *+xml subtypes regardless of case or parameters', () => {
    expect(isXmlMime('application/xml')).toBe(true);
    expect(isXmlMime('application/xml; charset=utf-8')).toBe(true);
    expect(isXmlMime('Application/XML')).toBe(true);
    expect(isXmlMime('application/xml-dtd')).toBe(true);
    expect(isXmlMime('application/xml-external-parsed-entity')).toBe(true);
    expect(isXmlMime('application/atom+xml')).toBe(true);
    expect(isXmlMime('application/xhtml+xml; charset=UTF-8')).toBe(true);
    expect(isXmlMime('image/svg+xml')).toBe(true);
    expect(isXmlMime('text/xml')).toBe(true);
  });

  it('rejects OOXML, legacy binary XML-named subtypes, and malformed values', () => {
    const ooxml = 'application/vnd.openxmlformats-officedocument';
    expect(isXmlMime(`${ooxml}.presentationml.presentation`)).toBe(false);
    expect(isXmlMime(`${ooxml}.wordprocessingml.document`)).toBe(false);
    expect(isXmlMime(`${ooxml}.spreadsheetml.sheet`)).toBe(false);
    expect(isXmlMime('application/vnd.sun.xml.writer')).toBe(false);
    expect(isXmlMime('application/+xml')).toBe(false);
    expect(isXmlMime('application/foo+xml-bar')).toBe(false);
    expect(isXmlMime('application/xml-')).toBe(false);
    expect(isXmlMime('application/xml/extra')).toBe(false);
    expect(isXmlMime('/xml')).toBe(false);
    expect(isXmlMime('xml')).toBe(false);
  });
});

describe('getPreviewKind', () => {
  it('does not classify OOXML files as text previews', () => {
    const ooxml = 'application/vnd.openxmlformats-officedocument';
    expect(getPreviewKind('deck.pptx', `${ooxml}.presentationml.presentation`)).toBe(false);
    expect(getPreviewKind('report.docx', `${ooxml}.wordprocessingml.document`)).toBe(false);
    expect(getPreviewKind('book.xlsx', `${ooxml}.spreadsheetml.sheet`)).toBe(false);
  });

  it('handles case-insensitive MIME types and preserves extension and text-source fallbacks', () => {
    expect(getPreviewKind('feed', 'Application/XML')).toBe('text');
    expect(getPreviewKind('report', 'Application/PDF')).toBe('pdf');
    expect(getPreviewKind('notes', 'TEXT/plain')).toBe('text');
    expect(getPreviewKind('config.xml', 'application/octet-stream')).toBe('text');
    expect(getPreviewKind('deck.pptx', undefined, FileSources.text)).toBe('text');
  });
});
