import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ErrorTypes, TWO_FACTOR_SIGN_IN_EXPIRED_CODE } from 'librechat-data-provider';
import TwoFactorScreen from '../TwoFactorScreen';
import { retryLogout } from '~/utils/logout';

const mockShowToast = jest.fn();
const mockVerify = jest.fn();
const mockCompleteAuthentication = jest.fn();
let mockVerifyOptions:
  | {
      onError: (error: unknown) => void;
      onSuccess: (data: { token?: string; user?: { id: string }; redirectTo?: string }) => void;
    }
  | undefined;

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ completeAuthentication: mockCompleteAuthentication }),
}));

jest.mock('~/data-provider', () => ({
  useVerifyTwoFactorTempMutation: (options: NonNullable<typeof mockVerifyOptions>) => {
    mockVerifyOptions = options;
    return { mutate: mockVerify };
  },
}));

function renderScreen(go?: (url: string) => void) {
  render(
    <MemoryRouter initialEntries={['/login/2fa?tempToken=temp-token']}>
      <Routes>
        <Route path="/login/2fa" element={<TwoFactorScreen go={go} />} />
        <Route path="/login" element={<div data-testid="login-page" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('TwoFactorScreen verification errors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyOptions = undefined;
  });

  it.each(['deadbeef', '0123456789abcdef0123456789abcdef'])(
    'submits the full legacy or new backup code: %s',
    async (code) => {
      renderScreen();
      fireEvent.click(screen.getByRole('button', { name: 'com_auth_two_factor_use_backup' }));
      const input = screen.getByRole('textbox', {
        name: 'com_ui_backup_code_verification_required',
      });
      expect(input).not.toHaveAttribute('maxlength');
      fireEvent.change(input, { target: { value: code } });
      fireEvent.click(screen.getByTestId('login-button'));
      await waitFor(() =>
        expect(mockVerify).toHaveBeenCalledWith({ tempToken: 'temp-token', backupCode: code }),
      );
    },
  );

  it('shows a localized message when the server rejects a cross-origin submission', () => {
    renderScreen();

    act(() => {
      mockVerifyOptions?.onError({
        response: {
          data: { message: 'Cross-site request rejected', code: ErrorTypes.AUTH_CROSS_ORIGIN },
        },
      });
    });

    expect(mockShowToast).toHaveBeenCalledWith({
      message: 'com_auth_error_login_cross_origin',
      status: 'error',
    });
  });

  it('marks a rejected code on the field and keeps toasting other verification failures', () => {
    renderScreen();

    act(() => {
      mockVerifyOptions?.onError({
        response: { data: { message: 'Invalid 2FA code or backup code' } },
      });
    });

    expect(mockShowToast).not.toHaveBeenCalled();
    expect(screen.getByText('com_auth_two_factor_rejected')).toBeInTheDocument();
    expect(
      screen.getByRole('textbox', { name: 'com_ui_2fa_verification_required' }),
    ).toHaveAttribute('aria-invalid', 'true');

    act(() => {
      mockVerifyOptions?.onError({ response: { data: { message: 'Too many attempts' } } });
    });

    expect(mockShowToast).toHaveBeenCalledWith({ message: 'Too many attempts', status: 'error' });
  });
});

it('completes normal authentication instead of navigating to the host root', () => {
  renderScreen();
  act(() => mockVerifyOptions?.onSuccess({ token: 'verified-token', user: { id: 'user-1' } }));
  expect(mockCompleteAuthentication).toHaveBeenCalledWith('verified-token', { id: 'user-1' });
});

it('loads the page an outside sign-in goes on with', () => {
  mockCompleteAuthentication.mockClear();
  const go = jest.fn();
  renderScreen(go);
  act(() => mockVerifyOptions?.onSuccess({ redirectTo: 'https://admin.example.com/auth?code=1' }));
  expect(go).toHaveBeenCalledWith('https://admin.example.com/auth?code=1');
  expect(mockCompleteAuthentication).not.toHaveBeenCalled();
});

it('returns to the login page when the sign-in is over', () => {
  mockShowToast.mockClear();
  renderScreen();
  act(() =>
    mockVerifyOptions?.onError({
      response: { status: 401, data: { code: TWO_FACTOR_SIGN_IN_EXPIRED_CODE } },
    }),
  );
  expect(screen.getByTestId('login-page')).toBeInTheDocument();
  expect(mockShowToast).toHaveBeenCalledWith({
    message: 'com_auth_two_factor_sign_in_expired',
    status: 'warning',
  });
});

it('does not finish authentication without both the session token and user', () => {
  renderScreen();
  act(() => mockVerifyOptions?.onSuccess({ token: 'verified-token' }));
  expect(mockCompleteAuthentication).not.toHaveBeenCalled();
});

it('verifies the code only after the logout retry in flight has answered', async () => {
  jest.clearAllMocks();
  let answer: () => void = () => undefined;
  retryLogout(
    () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
  );
  renderScreen();
  fireEvent.click(screen.getByRole('button', { name: 'com_auth_two_factor_use_backup' }));
  fireEvent.change(
    screen.getByRole('textbox', { name: 'com_ui_backup_code_verification_required' }),
    { target: { value: 'deadbeef' } },
  );
  fireEvent.click(screen.getByTestId('login-button'));

  await waitFor(() => expect(screen.getByTestId('login-button')).toBeDisabled());
  expect(mockVerify).not.toHaveBeenCalled();

  await act(async () => {
    answer();
  });
  await waitFor(() =>
    expect(mockVerify).toHaveBeenCalledWith({ tempToken: 'temp-token', backupCode: 'deadbeef' }),
  );
});
