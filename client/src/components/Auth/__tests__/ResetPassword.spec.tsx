import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import * as reactQuery from 'librechat-data-provider/react-query';
import { MemoryRouter, Route, Routes, Outlet } from 'react-router-dom';
import { CREDENTIAL_RETIREMENT_INCOMPLETE_CODE } from 'librechat-data-provider';
import ResetPassword from '~/components/Auth/ResetPassword';

jest.mock('librechat-data-provider/react-query', () => ({
  useResetPasswordMutation: jest.fn(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const mockUseResetPasswordMutation = jest.mocked(reactQuery.useResetPasswordMutation);

function renderWithFailure(error: unknown) {
  const setError = jest.fn();
  const setHeaderText = jest.fn();
  mockUseResetPasswordMutation.mockReturnValue({
    isSuccess: false,
    mutate: jest.fn((_data, options) => options?.onError?.(error, _data, undefined)),
  } as unknown as ReturnType<typeof reactQuery.useResetPasswordMutation>);
  render(
    <MemoryRouter initialEntries={['/reset-password?token=t&userId=u']}>
      <Routes>
        <Route
          element={
            <Outlet
              context={{ setError, setHeaderText, startupConfig: { minPasswordLength: 8 } }}
            />
          }
        >
          <Route path="/reset-password" element={<ResetPassword />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  return { setError, setHeaderText };
}

async function submitNewPassword() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('com_auth_password_new'), 'new-password-1');
  await user.type(screen.getByLabelText('com_auth_password_confirm'), 'new-password-1');
  await user.click(screen.getByRole('button', { name: 'com_auth_submit_registration' }));
}

describe('ResetPassword', () => {
  it('tells the user the new password is active when other sessions could not be signed out', async () => {
    const { setError } = renderWithFailure({
      response: { data: { code: CREDENTIAL_RETIREMENT_INCOMPLETE_CODE } },
    });

    await submitNewPassword();

    await waitFor(() =>
      expect(screen.getByText('com_auth_reset_password_incomplete')).toBeInTheDocument(),
    );
    expect(screen.getByRole('button', { name: 'com_auth_sign_in' })).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'com_auth_reset_password_success' }),
    ).toBeInTheDocument();
    expect(setError).not.toHaveBeenCalled();
  });

  it('reports an expired link when the server refuses it', async () => {
    renderWithFailure({ response: { status: 400, data: { code: 'INVALID_RESET_TOKEN' } } });

    await submitNewPassword();

    expect(
      await screen.findByRole('heading', { name: 'com_auth_link_expired' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_auth_send_new_link' })).toBeInTheDocument();
    expect(screen.queryByText('com_auth_reset_password_incomplete')).not.toBeInTheDocument();
  });

  it('keeps the form for a retry when the request fails on its way', async () => {
    renderWithFailure({ response: { status: 400, data: { message: 'Password reset failed' } } });

    await submitNewPassword();

    expect(await screen.findByText('com_auth_error_login_server')).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'com_auth_link_expired' }),
    ).not.toBeInTheDocument();
    expect(screen.getByLabelText('com_auth_password_new')).toBeInTheDocument();
  });

  it('reserves inline validation slots and links aria-describedby on invalid input', async () => {
    renderWithFailure({ response: { data: {} } });
    const passwordInput = screen.getByLabelText('com_auth_password_new');
    const confirmInput = screen.getByLabelText('com_auth_password_confirm');

    expect(document.getElementById('password-error')).toBeInTheDocument();
    expect(document.getElementById('confirm_password-error')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.type(passwordInput, 'short');
    await user.type(confirmInput, 'different');
    await user.click(screen.getByRole('button', { name: 'com_auth_submit_registration' }));

    expect(await screen.findByText('com_auth_password_min_length')).toBeInTheDocument();
    expect(screen.getByText('com_auth_password_not_match')).toBeInTheDocument();
    expect(passwordInput).toHaveAttribute('aria-describedby', 'password-error');
    expect(confirmInput).toHaveAttribute('aria-describedby', 'confirm_password-error');
  });
});
