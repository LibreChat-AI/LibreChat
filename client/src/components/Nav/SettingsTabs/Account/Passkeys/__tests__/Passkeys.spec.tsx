import React from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '@testing-library/react';
import Passkeys from '../Passkeys';

const mockClearPasswordError = jest.fn();
const mockRegisterPasskey = jest.fn();
const mockRefetchStartupConfig = jest.fn();
const mockPasskeysQuery = jest.fn();

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { maxPasskeysPerUser: 20 },
    refetch: mockRefetchStartupConfig,
  }),
  usePasskeysQuery: () => mockPasskeysQuery(),
  useRenamePasskeyMutation: () => ({ mutate: jest.fn() }),
  useDeletePasskeyMutation: () => ({ mutateAsync: jest.fn() }),
}));

jest.mock('~/hooks/Auth/usePasskey', () => ({
  isPasswordRejection: () => false,
  usePasskeyRegistration: () => ({
    registerPasskey: mockRegisterPasskey,
    isRegistering: false,
    passwordErrorKey: null,
    clearPasswordError: mockClearPasswordError,
  }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { provider: 'local' } }),
  useLocalize: () => (key: string) =>
    ({
      com_ui_passkeys: 'Passkeys',
      com_ui_passkeys_description: 'Passkeys description',
      com_ui_manage: 'Manage',
      com_ui_passkey_empty: 'No passkeys',
      com_ui_passkey_add: 'Add passkey',
      com_ui_passkey_confirm_password: 'Confirm your password',
      com_ui_passkey_confirm_password_description: 'Confirm before adding a passkey',
      com_ui_passkey_limit_reached: 'Passkey limit reached',
      com_ui_cancel: 'Cancel',
      com_ui_confirm: 'Confirm',
    })[key] ?? key,
}));

describe('Passkeys enrollment dialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPasskeysQuery.mockReturnValue({
      data: { passkeys: [] },
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: jest.fn(),
    });
  });

  it('refreshes startup configuration on each management dialog open', async () => {
    const user = userEvent.setup();
    render(<Passkeys />);
    expect(mockRefetchStartupConfig).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Passkeys' }));
    expect(mockRefetchStartupConfig).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Passkeys' })).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole('button', { name: 'Passkeys' }));
    expect(mockRefetchStartupConfig).toHaveBeenCalledTimes(2);
  });

  it('opens password confirmation in a separate dialog and restores focus on cancel', async () => {
    const user = userEvent.setup();
    render(<Passkeys />);

    await user.click(screen.getByRole('button', { name: 'Passkeys' }));
    const manageDialog = screen.getByRole('dialog', { name: 'Passkeys' });
    const addButton = screen.getByRole('button', { name: 'Add passkey' });

    await user.click(addButton);

    const addDialog = screen.getByRole('dialog', { name: 'Add passkey' });
    expect(addDialog).not.toBe(manageDialog);
    expect(manageDialog).not.toContainElement(addDialog);
    expect(within(addDialog).getByLabelText('Confirm your password')).toHaveFocus();
    expect(within(addDialog).getByRole('button', { name: 'Show secret' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(addButton).toHaveFocus());
    expect(screen.queryByRole('dialog', { name: 'Add passkey' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Passkeys' })).toBeInTheDocument();
  });

  it('shows ErrorCard with Retry on load error, omits Retry on 404, and keeps loaded passkeys on refresh error', async () => {
    const user = userEvent.setup();
    const refetch = jest.fn();
    mockPasskeysQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      error: new Error('500'),
      refetch,
    });
    const { unmount } = render(<Passkeys />);
    await user.click(screen.getByRole('button', { name: 'Passkeys' }));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_passkey_load_error');
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
    unmount();

    mockPasskeysQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      error: { isAxiosError: true, response: { status: 404 } },
      refetch: jest.fn(),
    });
    const second = render(<Passkeys />);
    await user.click(screen.getByRole('button', { name: 'Passkeys' }));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_passkey_load_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    second.unmount();

    mockPasskeysQuery.mockReturnValue({
      data: {
        passkeys: [
          { id: 'pk-1', name: 'Work laptop', createdAt: '2026-01-01T00:00:00Z', backedUp: true },
        ],
      },
      isLoading: false,
      isError: true,
      isFetching: false,
      error: new Error('refresh'),
      refetch: jest.fn(),
    });
    render(<Passkeys />);
    await user.click(screen.getByRole('button', { name: 'Passkeys' }));
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_passkey_load_error');
    expect(screen.getByText('Work laptop')).toBeInTheDocument();
  });
});
