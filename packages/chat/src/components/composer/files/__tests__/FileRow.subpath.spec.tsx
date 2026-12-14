/**
 * @jest-environment jsdom
 */
import React from 'react';
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';
import { FileSources } from 'librechat-data-provider';
import type { ExtendedFile } from '../../../../core/files';
import type { FilesHost } from '../../../../react/files';
import { FilesHostProvider } from '../../../../react/files';
import { initEnglish } from '../../../../__fixtures__/i18n';
import FileRow from '../FileRow';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, resolveAppUrl: (url?: string) => actual.resolveAppUrl(url, '/sub') };
});

beforeAll(initEnglish);

/** The thumbnail above the prompt input, rendered through the real Image and ImagePreview. */
describe('FileRow thumbnail under a subpath deployment', () => {
  const host: FilesHost = {
    renderEndpointIcon: () => null,
    useDeleteFile: () => jest.fn(),
    getPreviewUrl: () => undefined,
  };

  const renderRow = (file: ExtendedFile) =>
    render(
      <FilesHostProvider host={host}>
        <FileRow files={new Map([[file.file_id, file]])} setFiles={jest.fn()} />
      </FilesHostProvider>,
    );

  it('resolves the stored path of a file attached from "Your Files"', () => {
    // useAttachExisting stages an existing file with its stored path as the preview.
    const { container } = renderRow({
      file_id: 'f1',
      type: 'image/png',
      filepath: '/images/u1/a.png',
      preview: '/images/u1/a.png',
      filename: 'a.png',
      progress: 1,
      size: 1024,
      source: FileSources.local,
    });

    expect(container.querySelector('img')).toHaveAttribute('src', '/sub/images/u1/a.png');
  });

  it('leaves the blob preview of a fresh upload untouched', () => {
    const { container } = renderRow({
      file_id: 'f2',
      type: 'image/png',
      filepath: '/images/u1/b.png',
      preview: 'blob:http://localhost/b',
      filename: 'b.png',
      progress: 1,
      size: 1024,
      source: FileSources.local,
    });

    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:http://localhost/b');
  });
});
