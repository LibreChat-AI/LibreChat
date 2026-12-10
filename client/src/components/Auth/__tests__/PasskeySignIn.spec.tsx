import React from 'react';
import { ToastProvider } from '@librechat/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import PasskeySignIn from '../PasskeySignIn';

const mockStartAuthentication = jest.fn();
const mockGetPasskeyLoginOptions = jest.fn();
const mockVerifyPasskeyLogin = jest.fn();

jest.mock('@simplewebauthn/browser', () => ({
  startAuthentication: (...args: unknown[]) => mockStartAuthentication(...args),
  browserSupportsWebAuthn: () => true,
  browserSupportsWebAuthnAutofill: async () => false,
}));

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getPasskeyLoginOptions: (...args: unknown[]) => mockGetPasskeyLoginOptions(...args),
      verifyPasskeyLogin: (...args: unknown[]) => mockVerifyPasskeyLogin(...args),
    },
  };
});

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

function renderPasskeySignIn(enabled = true) {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route path="/login" element={<PasskeySignIn enabled={enabled} />} />
          <Route path="/login/2fa" element={<LocationDisplay />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

describe('PasskeySignIn', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function PublicKeyCredential() {},
    });
    mockGetPasskeyLoginOptions.mockResolvedValue({
      options: { challenge: 'challenge-1' },
      sessionId: 'session-1',
    });
  });

  it('returns null when passkey sign-in is disabled', () => {
    const { container } = renderPasskeySignIn(false);
    expect(container.querySelector('[data-testid="passkey"]')).toBeNull();
  });

  it('uses logical gap-3 and start-aligned label, shows busy spinner during ceremony, and completes sign-in', async () => {
    let rejectManual: (error: Error) => void = () => undefined;
    const pendingCeremony = new Promise((_resolve, reject) => {
      rejectManual = reject;
    });
    mockStartAuthentication.mockReturnValueOnce(pendingCeremony);

    renderPasskeySignIn(true);

    const button = screen.getByTestId('passkey');
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-busy', 'false');
    expect(button.className).toContain('gap-3');
    expect(button.className).not.toContain('space-x-3');

    const iconWrapper = button.firstElementChild as HTMLElement;
    expect(iconWrapper.className).toContain('shrink-0');
    expect(iconWrapper.querySelector('svg')).not.toBeNull();
    expect(iconWrapper.querySelector('.spinner')).toBeNull();

    const label = button.querySelector('p');
    expect(label).not.toBeNull();
    expect(label?.textContent).toBeTruthy();
    expect(label?.className).toContain('min-w-0');
    expect(label?.className).toContain('text-start');

    // Trigger real usePasskeySignIn ceremony -> button becomes busy, disabled, and swaps icon for Spinner.
    fireEvent.click(button);

    await waitFor(() => expect(mockGetPasskeyLoginOptions).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockStartAuthentication).toHaveBeenCalledTimes(1));
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(iconWrapper.querySelector('.spinner')).not.toBeNull();

    // User dismissing the WebAuthn prompt clears the busy state and restores the passkey icon.
    await act(async () => {
      rejectManual(Object.assign(new Error('dismissed'), { name: 'NotAllowedError' }));
      await pendingCeremony.catch(() => undefined);
    });

    await waitFor(() => expect(button).toBeEnabled());
    expect(button).toHaveAttribute('aria-busy', 'false');
    expect(iconWrapper.querySelector('.spinner')).toBeNull();

    // Completing the real WebAuthn ceremony calls verifyPasskeyLogin and navigates to the next step.
    const credential = { id: 'cred-1', rawId: 'cred-1', response: {}, type: 'public-key' };
    mockStartAuthentication.mockResolvedValueOnce(credential);
    mockVerifyPasskeyLogin.mockResolvedValueOnce({
      twoFAPending: true,
      tempToken: 'temp-2fa-token',
    });

    fireEvent.click(button);

    await waitFor(() =>
      expect(mockVerifyPasskeyLogin).toHaveBeenCalledWith({
        credential,
        sessionId: 'session-1',
      }),
    );
    expect(await screen.findByTestId('location')).toHaveTextContent(
      '/login/2fa?tempToken=temp-2fa-token',
    );
  });
});
