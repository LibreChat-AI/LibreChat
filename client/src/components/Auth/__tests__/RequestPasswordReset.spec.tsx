import * as router from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useRequestPasswordResetMutation } from 'librechat-data-provider/react-query';
import RequestPasswordReset from '../RequestPasswordReset';
import { AUTH_EMAIL_MAX_LENGTH } from '~/utils/email';

jest.mock('librechat-data-provider/react-query');
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useOutletContext: jest.fn(),
}));
jest.mock('~/hooks', () => ({
  useLocalize: jest.requireActual('~/hooks/useLocalize').default,
}));

const mockSetHeaderText = jest.fn();
const mockMutate = jest.fn();
const mockUseRequestPasswordReset = jest.mocked(useRequestPasswordResetMutation);

function setup(emailEnabled: boolean | null = true, isLoading = false) {
  jest.mocked(router.useOutletContext).mockReturnValue({
    startupConfig: emailEnabled === null ? null : { emailEnabled },
    setHeaderText: mockSetHeaderText,
  });
  mockUseRequestPasswordReset.mockReturnValue({
    context: undefined,
    data: undefined,
    error: null,
    failureCount: 0,
    failureReason: null,
    isError: false,
    ...(isLoading
      ? { isIdle: false, isLoading: true, status: 'loading' as const }
      : { isIdle: true, isLoading: false, status: 'idle' as const }),
    isPaused: false,
    isSuccess: false,
    variables: undefined,
    reset: jest.fn(),
    mutate: mockMutate,
    mutateAsync: jest.fn(),
  });
  return render(<RequestPasswordReset />);
}

describe('RequestPasswordReset', () => {
  beforeEach(() => mockMutate.mockReset());

  it('offers administrator recovery without accepting an address when email is disabled', () => {
    setup(false);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Contact your administrator to reset your password.',
    );
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute(
      'href',
      '/login?redirect=false',
    );
    expect(screen.queryByText(/reset link is on its way/)).not.toBeInTheDocument();
    expect(mockMutate).not.toHaveBeenCalled();
    expect(mockSetHeaderText).not.toHaveBeenCalled();
  });

  it('does not offer the reset form before deployment configuration has loaded', () => {
    setup(null);
    expect(screen.queryByRole('form')).not.toBeInTheDocument();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it.each(['success', 'error'])(
    'uses the same generic emailed outcome after %s',
    async (outcome) => {
      mockMutate.mockImplementation((_data, options) => {
        if (outcome === 'success') {
          options.onSuccess({ link: 'https://example.com/reset-password?token=legacy-secret' });
        } else {
          options.onError(new Error('network failed'));
        }
      });
      setup();
      await userEvent.type(screen.getByRole('textbox', { name: 'Email' }), 'user@example.com');
      await userEvent.click(screen.getByRole('button', { name: 'Continue with password reset' }));

      expect(await screen.findByRole('heading', { name: 'Check your email' })).toBeInTheDocument();
      expect(
        screen.getByText('If user@example.com has an account, a reset link is on its way.'),
      ).toBeInTheDocument();
      expect(mockMutate).toHaveBeenCalledWith({ email: 'user@example.com' }, expect.any(Object));
      expect(screen.queryByRole('form')).not.toBeInTheDocument();
      expect(screen.getAllByRole('link')).toHaveLength(1);
      expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute(
        'href',
        '/login?redirect=false',
      );
    },
  );

  it('disables submission while recovery is pending', () => {
    setup(true, true);
    expect(screen.getByRole('button', { name: 'Continue with password reset' })).toBeDisabled();
  });

  it('reserves the email field error slot and transitions the floating label without layout properties', async () => {
    const { container } = setup(true, false);
    const emailInput = screen.getByRole('textbox', { name: 'Email' });
    const label = container.querySelector('label[for="email"]');
    const errorSlot = container.querySelector('#email-error');

    expect(errorSlot).toBeInTheDocument();
    expect(errorSlot).not.toHaveAttribute('role', 'alert');
    expect(label).toHaveClass('top-1/2', 'transition-[translate,scale,color]');
    expect(label?.className).not.toContain('transition-all');

    await userEvent.click(screen.getByRole('button', { name: 'Continue with password reset' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Email is required');
    expect(emailInput).toHaveAttribute('aria-describedby', 'email-error');
  });

  function buildResetEmail(totalLength: number): string {
    const local = 'a'.repeat(Math.min(60, totalLength - 12));
    let remaining = totalLength - local.length - 1 - 4;
    const labels: string[] = [];
    while (remaining > 60) {
      labels.push('b'.repeat(59));
      remaining -= 60;
    }
    labels.push('c'.repeat(remaining));
    return `${local}@${labels.join('.')}.com`;
  }

  it.each([120, 121, AUTH_EMAIL_MAX_LENGTH])(
    'accepts and submits password reset for valid %i-character emails',
    async (length) => {
      const email = buildResetEmail(length);
      setup();
      fireEvent.change(screen.getByRole('textbox', { name: 'Email' }), {
        target: { value: email },
      });
      await userEvent.click(screen.getByRole('button', { name: 'Continue with password reset' }));

      await waitFor(() => {
        expect(mockMutate).toHaveBeenCalledWith({ email }, expect.any(Object));
      });
    },
  );

  it('moves focus to the result once the request is sent, so it is announced', async () => {
    mockMutate.mockImplementation((_data, options) => options?.onSuccess?.());
    setup();

    await userEvent.type(screen.getByRole('textbox', { name: 'Email' }), 'user@example.com');
    await userEvent.click(screen.getByRole('button', { name: 'Continue with password reset' }));

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toHaveFocus();
  });

  it('rejects emails above the supported upper bound and invalid email addresses', async () => {
    const overLimitEmail = buildResetEmail(AUTH_EMAIL_MAX_LENGTH + 1);
    setup();
    const emailInput = screen.getByRole('textbox', { name: 'Email' });
    const submitButton = screen.getByRole('button', { name: 'Continue with password reset' });

    fireEvent.change(emailInput, { target: { value: overLimitEmail } });
    await userEvent.click(submitButton);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      `Email should not be longer than ${AUTH_EMAIL_MAX_LENGTH} characters`,
    );
    expect(submitButton).toBeDisabled();
    expect(mockMutate).not.toHaveBeenCalled();

    fireEvent.change(emailInput, { target: { value: 'invalid@domain' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'You must enter a valid email address',
    );
    expect(submitButton).toBeDisabled();
    expect(mockMutate).not.toHaveBeenCalled();
  });
});
