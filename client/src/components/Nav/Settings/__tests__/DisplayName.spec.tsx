import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DisplayName from '../DisplayName';

const mockToast = jest.fn();
jest.mock('librechat-data-provider', () => {
  const original = jest.requireActual('librechat-data-provider');
  return {
    ...original,
    dataService: { ...original.dataService, updateDisplayName: jest.fn() },
  };
});
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => ({
  useGetUserQuery: () => ({ data: { name: 'Old' } }),
}));

afterEach(() => {
  jest.restoreAllMocks();
  mockToast.mockClear();
});

it('keeps an invalid or failed draft editable and updates the cached name on retry', async () => {
  const saveName = jest
    .mocked(dataService.updateDisplayName)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ name: 'New' });
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  client.setQueryData([QueryKeys.user], { name: 'Old', email: 'test@example.com' });
  render(
    <QueryClientProvider client={client}>
      <DisplayName />
    </QueryClientProvider>,
  );
  const field = screen.getByRole('textbox', { name: 'com_ui_display_name' });
  const save = screen.getByRole('button', { name: 'com_ui_save' });

  expect(save).toBeDisabled();
  await userEvent.clear(field);
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(save).toBeDisabled();
  await userEvent.type(field, 'New');
  await userEvent.click(save);
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' })),
  );
  expect(field).toHaveValue('New');
  expect(client.getQueryData([QueryKeys.user])).toMatchObject({ name: 'Old' });
  await userEvent.click(save);
  await waitFor(() =>
    expect(client.getQueryData([QueryKeys.user])).toEqual({
      name: 'New',
      email: 'test@example.com',
    }),
  );
  expect(saveName).toHaveBeenCalledTimes(2);
  client.clear();
});
