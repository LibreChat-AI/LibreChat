import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { mergeFileConfig } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  GENERIC_MIME_TYPE,
  getMimeTypeFromFileName,
  resolveSharePointContentType,
  useSharePointBatchDownload,
} from '../sharepoint';
import { validateFiles } from '~/utils/files';

describe('resolveSharePointContentType', () => {
  it('preserves specific content-type headers, strips parameters, and normalizes aliases', () => {
    expect(resolveSharePointContentType('application/pdf; charset=UTF-8', 'document.pdf')).toBe(
      'application/pdf',
    );
    expect(resolveSharePointContentType('image/png', 'photo.png')).toBe('image/png');
    expect(resolveSharePointContentType('text/plain; charset=utf-8', 'notes.txt')).toBe(
      'text/plain',
    );
    expect(resolveSharePointContentType('text/x-markdown; charset=utf-8', 'readme.md')).toBe(
      'text/markdown',
    );
  });

  it('falls back to getMimeTypeFromFileName when header is application/octet-stream', () => {
    expect(resolveSharePointContentType('application/octet-stream', 'data.csv')).toBe('text/csv');
    expect(
      resolveSharePointContentType('application/octet-stream; charset=binary', 'financials.xlsx'),
    ).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(resolveSharePointContentType('application/octet-stream', 'slides.pptx')).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    expect(resolveSharePointContentType('application/octet-stream', 'doc.docx')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    expect(resolveSharePointContentType('application/octet-stream', 'manual.pdf')).toBe(
      'application/pdf',
    );
    expect(resolveSharePointContentType('application/octet-stream', 'photo.PNG')).toBe('image/png');
  });

  it('falls back to inferMimeType for source, code, and extensionless files when header is octet-stream', () => {
    expect(resolveSharePointContentType('application/octet-stream', 'script.py')).toBe(
      'text/x-python',
    );
    expect(resolveSharePointContentType('application/octet-stream', 'config.json')).toBe(
      'application/json',
    );
    expect(resolveSharePointContentType('application/octet-stream', 'readme.md')).toBe(
      'text/markdown',
    );
    expect(resolveSharePointContentType('application/octet-stream', 'Dockerfile')).toBe(
      'text/plain',
    );
    expect(resolveSharePointContentType('application/octet-stream', '.env')).toBe('text/plain');
    expect(resolveSharePointContentType('application/octet-stream', 'photo.heic')).toBe(
      'image/heic',
    );
  });

  it('falls back to extension resolution when header is null, empty, or parameter-only', () => {
    expect(resolveSharePointContentType(null, 'table.csv')).toBe('text/csv');
    expect(resolveSharePointContentType(undefined, 'app.py')).toBe('text/x-python');
    expect(resolveSharePointContentType('', 'document.pdf')).toBe('application/pdf');
    expect(resolveSharePointContentType('; charset=utf-8', 'document.pdf')).toBe('application/pdf');
  });

  it('returns application/octet-stream for unmapped, extensionless, and prototype-named files', () => {
    expect(resolveSharePointContentType('application/octet-stream', 'archive.7z')).toBe(
      GENERIC_MIME_TYPE,
    );
    expect(resolveSharePointContentType(null, 'unrecognized_file')).toBe(GENERIC_MIME_TYPE);
    expect(resolveSharePointContentType(null, 'pdf')).toBe(GENERIC_MIME_TYPE);
    expect(resolveSharePointContentType('application/octet-stream', 'dir.pdf/noext')).toBe(
      GENERIC_MIME_TYPE,
    );
    expect(resolveSharePointContentType('application/octet-stream', 'file.constructor')).toBe(
      GENERIC_MIME_TYPE,
    );
    expect(getMimeTypeFromFileName('file.toString')).toBe(GENERIC_MIME_TYPE);
  });
});

describe('useSharePointBatchDownload', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('resolves SharePoint octet-stream and parameterized headers into Files accepted by validateFiles', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);

    const headersByFile: Record<string, string> = {
      'manual.pdf': 'application/octet-stream',
      'data.csv': 'text/csv; charset=utf-8',
      'archive.7z': 'application/octet-stream',
    };

    global.fetch = jest.fn().mockImplementation((url: string) => {
      const match = Object.keys(headersByFile).find((name) => url.includes(name));
      const contentType = match ? headersByFile[match] : GENERIC_MIME_TYPE;
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: {
          get: (key: string) => (key.toLowerCase() === 'content-type' ? contentType : null),
        },
        blob: () => Promise.resolve(new Blob(['sample-bytes'], { type: contentType })),
      });
    });

    const { result } = renderHook(() => useSharePointBatchDownload(), { wrapper });

    let downloaded: File[] = [];
    await act(async () => {
      downloaded = await result.current.mutateAsync({
        accessToken: 'token',
        files: [
          {
            id: '1',
            name: 'manual.pdf',
            size: 12,
            webUrl: 'https://contoso.sharepoint.com/manual.pdf',
            downloadUrl: 'https://example.test/manual.pdf',
            driveId: 'd1',
            itemId: 'i1',
            sharePointItem: {},
          },
          {
            id: '2',
            name: 'data.csv',
            size: 12,
            webUrl: 'https://contoso.sharepoint.com/data.csv',
            downloadUrl: 'https://example.test/data.csv',
            driveId: 'd1',
            itemId: 'i2',
            sharePointItem: {},
          },
          {
            id: '3',
            name: 'archive.7z',
            size: 12,
            webUrl: 'https://contoso.sharepoint.com/archive.7z',
            downloadUrl: 'https://example.test/archive.7z',
            driveId: 'd1',
            itemId: 'i3',
            sharePointItem: {},
          },
        ],
      });
    });

    expect(downloaded.map((file) => file.type)).toEqual([
      'application/pdf',
      'text/csv',
      GENERIC_MIME_TYPE,
    ]);

    const mergedConfig = mergeFileConfig(undefined);
    const setError = jest.fn();

    expect(
      validateFiles({
        files: new Map(),
        fileList: downloaded.slice(0, 2),
        setError,
        endpointFileConfig: mergedConfig.endpoints.agents,
        fileConfig: mergedConfig,
      }),
    ).toBe(true);
    expect(setError).not.toHaveBeenCalled();

    expect(
      validateFiles({
        files: new Map(),
        fileList: [downloaded[2]],
        setError,
        endpointFileConfig: mergedConfig.endpoints.agents,
        fileConfig: mergedConfig,
      }),
    ).toBe(false);
    expect(setError).toHaveBeenCalledWith(`Unsupported file type: ${GENERIC_MIME_TYPE}`);
  });
});
