import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { request, QueryKeys } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DisplayName from '../DisplayName';

const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));
jest.mock('~/data-provider', () => jest.requireActual('~/data-provider/Auth/queries'));

afterEach(() => {
  jest.restoreAllMocks();
  mockToast.mockClear();
});

it('keeps an invalid or failed draft editable and updates the cached name on retry', async () => {
  const saveName = jest
    .spyOn(request, 'patch')
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ name: 'New' });
  const refetch = jest
    .spyOn(request, 'get')
    .mockResolvedValue({ name: 'New', email: 'test@example.com' });
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  client.setQueryData([QueryKeys.user], { name: 'Old', email: 'test@example.com' });
  render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <DisplayName />
      </RecoilRoot>
    </QueryClientProvider>,
  );
  const edit = screen.getByRole('button', { name: 'com_ui_edit_display_name' });
  await userEvent.click(edit);
  const initial = screen.getByRole('textbox');
  expect(initial).toHaveFocus();
  expect(initial).toHaveValue('Old');
  await userEvent.type(initial, ' discarded');
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(edit).toHaveFocus());
  await userEvent.click(edit);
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
  await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  expect(edit).toHaveFocus();
  expect(screen.getByText('New')).toBeInTheDocument();
  expect(saveName).toHaveBeenCalledTimes(2);
  client.clear();
});
