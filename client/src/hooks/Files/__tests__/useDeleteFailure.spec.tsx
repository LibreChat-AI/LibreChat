import { renderHook } from '@testing-library/react';
import useDeleteFailure from '../useDeleteFailure';

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string, values?: { date?: string }) =>
    values?.date ? `${key}(${values.date})` : key,
}));

const describeFailure = (locked?: Parameters<ReturnType<typeof useDeleteFailure>>[0]) =>
  renderHook(() => useDeleteFailure()).result.current(locked);

it('falls back to the general message when nothing is locked', () => {
  expect(describeFailure()).toBe('com_ui_delete_partial_failure');
  expect(describeFailure([])).toBe('com_ui_delete_partial_failure');
});

it('names the latest time and points to an admin where only an admin can help', () => {
  const early = '2026-12-27T12:00:00.000Z';
  const late = '2026-12-29T12:00:00.000Z';
  const message = describeFailure([
    { file_id: 'a', until: late },
    { file_id: 'b' },
    { file_id: 'c', until: early },
  ]);
  const date = new Date(late).toLocaleString(document.documentElement.lang || undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  expect(message).toBe(`com_files_locked_admin com_files_locked_until(${date})`);
});

it('says an admin has to finish the setup when the server is not set up to delete', () => {
  const { result } = renderHook(() => useDeleteFailure());

  expect(result.current([], true)).toBe('com_files_delete_setup');
  expect(result.current([{ file_id: 'a' }], true)).toBe(
    'com_files_locked_admin com_files_delete_setup',
  );
});
