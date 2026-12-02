import { render, screen, fireEvent } from '@testing-library/react';
import { isLogoutPending, markLogoutPending } from '~/utils';
import SocialButton from '~/components/Auth/SocialButton';

describe('SocialButton', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('clears a pending logout when the user starts a social login', () => {
    markLogoutPending();
    render(
      <SocialButton
        id="google"
        enabled
        serverDomain="mock-server"
        oauthPath="google"
        Icon={() => null}
        label="Continue with Google"
      />,
    );

    const link = screen.getByRole('link', { name: 'Continue with Google' });
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);

    expect(isLogoutPending()).toBe(false);
  });
});
