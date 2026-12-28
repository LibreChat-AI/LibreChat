import { renderHook } from '@testing-library/react';
import type { ExtendedFile } from '~/common';
import useUploadStatus from '../useUploadStatus';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const files = (...entries: Array<[string, number]>) =>
  new Map(entries.map(([id, progress]) => [id, { file_id: id, progress } as ExtendedFile]));

describe('useUploadStatus', () => {
  test('says an upload started, then that it completed, and nothing once it failed', () => {
    const { result, rerender } = renderHook((map) => useUploadStatus(map), {
      initialProps: files(['saved', 1]),
    });
    expect(result.current).toBe('');

    rerender(files(['saved', 1], ['new', 0.2]));
    expect(result.current).toBe('com_ui_uploading_files');

    rerender(files(['saved', 1], ['new', 1]));
    expect(result.current).toBe('com_ui_upload_complete');

    /* A failed upload is removed; the file that was already attached has not just completed. */
    rerender(files(['saved', 1]));
    expect(result.current).toBe('');

    /* A later upload that fails is not completed by an earlier one that is still attached. */
    rerender(files(['saved', 1], ['done', 0.2]));
    rerender(files(['saved', 1], ['done', 1]));
    rerender(files(['saved', 1], ['done', 1], ['broken', 0.2]));
    rerender(files(['saved', 1], ['done', 1]));
    expect(result.current).toBe('');

    /* Nor by another of its own batch: one of these two failed. */
    rerender(files(['one', 0.2], ['two', 0.2]));
    rerender(files(['one', 1], ['two', 0.6]));
    rerender(files(['one', 1]));
    expect(result.current).toBe('');
  });
});
