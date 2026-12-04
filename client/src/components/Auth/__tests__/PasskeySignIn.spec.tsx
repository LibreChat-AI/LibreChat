import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import PasskeySignIn from '../PasskeySignIn';

const mockSignIn = jest.fn();
let mockIsSigningIn = false;

jest.mock('~/hooks/Auth/usePasskey', () => ({
  usePasskeySignIn: () => ({ signIn: mockSignIn, isSigningIn: mockIsSigningIn }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('PasskeySignIn', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsSigningIn = false;
  });

  it('uses logical gap-3 spacing and start-aligned label matching SocialButton', () => {
    render(<PasskeySignIn enabled={true} />);

    const button = screen.getByTestId('passkey');
    expect(button.className).toContain('gap-3');
    expect(button.className).not.toContain('space-x-3');

    const label = screen.getByText('com_auth_passkey_login');
    expect(label.className).toContain('min-w-0');
    expect(label.className).toContain('text-start');

    fireEvent.click(button);
    expect(mockSignIn).toHaveBeenCalledTimes(1);
  });

  it('renders nothing when disabled', () => {
    const { container } = render(<PasskeySignIn enabled={false} />);
    expect(container.firstChild).toBeNull();
  });
});
