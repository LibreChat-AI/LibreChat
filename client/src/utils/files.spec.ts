import i18n from 'i18next';
import type { ExtendedFile } from '~/common';
import { formatDate, hasIncompleteFiles, normalizeExportFilename } from './files';

describe('hasIncompleteFiles', () => {
  const createFile = (file_id: string, progress: number): ExtendedFile => ({
    file_id,
    progress,
    size: 1,
  });

  it('returns true while any attachment is still uploading', () => {
    const files = new Map([
      ['complete', createFile('complete', 1)],
      ['uploading', createFile('uploading', 0.9)],
    ]);

    expect(hasIncompleteFiles(files)).toBe(true);
  });

  it('allows sending a pending paste that has a synchronous inline fallback', () => {
    const files = new Map<string, ExtendedFile>([
      ['paste', { ...createFile('paste', 0), pastedText: 'the exact pasted text' }],
    ]);
    expect(hasIncompleteFiles(files)).toBe(false);
    files.set('upload', createFile('upload', 0.2));
    expect(hasIncompleteFiles(files)).toBe(true);
  });

  it('returns false as soon as every attachment is complete', () => {
    const files = new Map([
      ['first', createFile('first', 1)],
      ['second', createFile('second', 1)],
    ]);

    expect(hasIncompleteFiles(files)).toBe(false);
  });
});

describe('normalizeExportFilename', () => {
  it('replaces every whitespace run with a single underscore', () => {
    expect(normalizeExportFilename('Word1 Word2 Word3')).toBe('Word1_Word2_Word3');
  });

  it('collapses consecutive whitespace into one underscore', () => {
    expect(normalizeExportFilename('Word1  Word2\tWord3')).toBe('Word1_Word2_Word3');
  });

  it('leaves filenames without whitespace unchanged', () => {
    expect(normalizeExportFilename('single-word_name')).toBe('single-word_name');
  });

  it('handles an empty string', () => {
    expect(normalizeExportFilename('')).toBe('');
  });

  it('never leaves whitespace, so downstream whitespace-based formatters are no-ops', () => {
    const inputs = ['Word1 Word2 Word3', ' leading', 'trailing ', 'tab\there', 'a  b   c'];
    for (const input of inputs) {
      expect(normalizeExportFilename(input)).not.toMatch(/\s/);
    }
  });
});

describe('formatDate', () => {
  const sampleDate = '2026-11-27T12:00:00.000Z';

  it('returns empty string for empty or invalid date strings', () => {
    expect(formatDate('')).toBe('');
    expect(formatDate('not-a-date')).toBe('');
  });

  it('formats dates using an explicit locale for full and compact views', () => {
    const expectedDeFull = new Intl.DateTimeFormat('de', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(new Date(sampleDate));
    const expectedFrFull = new Intl.DateTimeFormat('fr', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(new Date(sampleDate));
    const expectedDeCompact = new Intl.DateTimeFormat('de', {
      month: 'numeric',
      day: 'numeric',
      year: '2-digit',
    }).format(new Date(sampleDate));

    expect(formatDate(sampleDate, false, 'de')).toBe(expectedDeFull);
    expect(formatDate(sampleDate, false, 'fr')).toBe(expectedFrFull);
    expect(formatDate(sampleDate, true, 'de')).toBe(expectedDeCompact);
  });

  it('uses active i18n language when no explicit locale is provided', () => {
    const originalResolved = Object.getOwnPropertyDescriptor(i18n, 'resolvedLanguage');
    Object.defineProperty(i18n, 'resolvedLanguage', {
      value: 'de',
      configurable: true,
      writable: true,
    });
    try {
      const expectedDe = new Intl.DateTimeFormat('de', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(new Date(sampleDate));
      expect(formatDate(sampleDate)).toBe(expectedDe);
    } finally {
      if (originalResolved) {
        Object.defineProperty(i18n, 'resolvedLanguage', originalResolved);
      } else {
        Reflect.deleteProperty(i18n, 'resolvedLanguage');
      }
    }
  });

  it('falls back cleanly when given an invalid locale tag', () => {
    const expectedFallback = new Intl.DateTimeFormat(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    }).format(new Date(sampleDate));
    expect(formatDate(sampleDate, false, 'not_a_valid_locale_tag!!!')).toBe(expectedFallback);
  });
});
