import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import type { AccountFilesFailure } from 'librechat-data-provider';
import { formatDateTime } from '~/utils/clock';
import DeleteAccount from '../DeleteAccount';

const mockMutate = jest.fn();
const mockReset = jest.fn();
let mockError: unknown = null;

jest.mock('~/hooks', () => ({
  useClockFormat: () => false,
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${Object.values(values).join(' | ')}` : key,
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { email: 'me@example.com' }, logout: jest.fn() }),
}));

jest.mock('~/data-provider', () => ({
  useDeleteUserMutation: () => ({
    mutate: mockMutate,
    isLoading: false,
    error: mockError,
    reset: mockReset,
  }),
}));

function failure(status: number, data: Partial<AccountFilesFailure> & { message?: string }) {
  const config = { headers: new AxiosHeaders() };
  return new AxiosError('failed', undefined, config, undefined, {
    status,
    data,
    config,
    headers: {},
    statusText: '',
  });
}

async function openDialog() {
  const user = userEvent.setup();
  render(<DeleteAccount />);
  await user.click(screen.getByRole('button', { name: 'com_nav_delete_account' }));
  await screen.findByRole('dialog');
  return user;
}

beforeEach(() => {
  mockError = null;
  jest.clearAllMocks();
});

const until = '2026-12-28T10:00:00.000Z';
const locked: AccountFilesFailure = {
  code: 'ACCOUNT_FILES_LOCKED',
  count: 1,
  filenames: ['a.csv'],
};

it.each([
  [
    'a lock that ends',
    failure(409, { ...locked, until }),
    `com_nav_delete_account_locked_until a.csv | ${formatDateTime(until, false)}`,
  ],
  ['a lock without an end', failure(409, locked), 'com_nav_delete_account_locked a.csv'],
  [
    'more files than are listed',
    failure(500, { code: 'ACCOUNT_FILES_NOT_DELETED', count: 7, filenames: ['a.csv', 'b.csv'] }),
    'com_nav_delete_account_files a.csv, b.csv, and com_nav_delete_account_more 5',
  ],
  [
    'a server that is not set up to delete the files',
    failure(500, { code: 'ACCOUNT_FILES_BLOCKED', count: 1, filenames: ['a.csv'] }),
    'com_nav_delete_account_setup a.csv',
  ],
  ['a wrong second factor', failure(400, { message: 'Invalid' }), 'com_ui_2fa_invalid'],
  ['an unknown failure', failure(500, { message: 'no' }), 'com_nav_delete_account_failed'],
  ['no answer', new Error('offline'), 'com_nav_delete_account_failed'],
])('explains %s', async (_name, error, message) => {
  mockError = error;
  await openDialog();
  expect(screen.getByRole('alert')).toHaveTextContent(message);
});

it('shows no failure at first and forgets one when the dialog closes', async () => {
  const user = await openDialog();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  await user.type(
    screen.getByLabelText('com_nav_delete_account_email_placeholder'),
    'me@example.com',
  );
  await user.click(screen.getByRole('button', { name: 'com_nav_delete_account_button' }));
  expect(mockMutate).toHaveBeenCalledTimes(1);
  await user.keyboard('{Escape}');
  expect(mockReset).toHaveBeenCalledTimes(1);
});
