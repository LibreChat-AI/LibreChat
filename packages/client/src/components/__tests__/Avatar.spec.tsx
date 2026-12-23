import React from 'react';
import '@testing-library/jest-dom';
import { render, screen, fireEvent } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import Avatar from '../Avatar';

const makeUser = (overrides: Partial<TUser> = {}): TUser =>
  ({
    id: 'user-1',
    name: 'Ada Lovelace',
    username: 'ada',
    email: 'ada@example.com',
    avatar: '/images/ada.png',
    ...overrides,
  }) as TUser;

describe('Avatar', () => {
  it('shows neutral initials until a photo is supplied', () => {
    const { rerender } = render(<Avatar variant="neutral" user={makeUser({ avatar: '' })} />);
    expect(screen.getByRole('img', { name: "Ada Lovelace's avatar" })).toHaveTextContent('AL');
    rerender(<Avatar variant="neutral" user={makeUser()} />);
    expect(screen.getByRole('img')).toHaveAttribute('src', '/images/ada.png');
  });

  it('renders proportional square cover geometry inside a non-shrinking circular frame', () => {
    const { container } = render(<Avatar user={makeUser()} size={32} />);
    const img = screen.getByRole('img', { name: "Ada Lovelace's avatar" });

    expect(img).toHaveClass('h-full', 'w-full', 'rounded-full', 'object-cover');
    expect(img).toHaveClass('opacity-0');
    expect(container.firstElementChild).toHaveClass(
      'relative',
      'shrink-0',
      'overflow-hidden',
      'rounded-full',
    );
    expect(container.firstElementChild).toHaveStyle({ width: '2rem', height: '2rem' });

    fireEvent.load(img);
    expect(img).toHaveClass('opacity-100');
  });

  it('recovers immediately when user.avatar changes after a prior load failure (BU-C01)', () => {
    const { rerender, container } = render(
      <Avatar user={makeUser({ avatar: '/images/broken-404.png' })} size={28} />,
    );

    fireEvent.error(screen.getByRole('img', { name: "Ada Lovelace's avatar" }));
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(container.firstElementChild).toHaveClass('shrink-0', 'rounded-full');
    expect(container.firstElementChild).toHaveStyle({ width: '1.75rem', height: '1.75rem' });

    rerender(<Avatar user={makeUser({ avatar: '/images/recovered.png' })} size={28} />);
    const img = screen.getByRole('img', { name: "Ada Lovelace's avatar" });
    expect(img).toHaveAttribute('src', '/images/recovered.png');
    fireEvent.load(img);
    expect(img).toHaveClass('opacity-100');
  });

  it('preserves explicit accessible alt on fallback and hides decorative alt="" on both states', () => {
    const { rerender } = render(
      <Avatar user={makeUser({ avatar: '/images/broken.png' })} alt="Profile photo for Ada" />,
    );
    fireEvent.error(screen.getByRole('img', { name: 'Profile photo for Ada' }));
    expect(screen.getByRole('img', { name: 'Profile photo for Ada' })).toBeInTheDocument();

    const { container } = render(
      <Avatar user={makeUser({ avatar: '/images/broken.png' })} alt="" />,
    );
    const decorativeImg = container.querySelector('img');
    expect(decorativeImg).toHaveAttribute('alt', '');
    expect(decorativeImg).toHaveAttribute('aria-hidden', 'true');
    if (decorativeImg) {
      fireEvent.error(decorativeImg);
    }
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true');
    expect(container.firstElementChild).not.toHaveAttribute('role', 'img');

    // Keep default alt={undefined} fallback aria-hidden="true" for AccountSettings / contrast tests
    rerender(<Avatar user={makeUser({ avatar: '' })} />);
    expect(screen.queryByRole('img', { name: 'Profile photo for Ada' })).not.toBeInTheDocument();
  });

  it('avoids malformed alt text when user fields are blank and rejects invalid URL schemes', () => {
    const { container } = render(
      <Avatar user={makeUser({ name: '', username: '', email: '', avatar: '/images/anon.png' })} />,
    );
    expect(screen.getByRole('img', { name: 'Avatar' })).toBeInTheDocument();

    const { container: invalidContainer } = render(
      <Avatar
        user={makeUser({ name: '', username: '', email: '', avatar: 'javascript:alert(1)' })}
      />,
    );
    expect(invalidContainer.querySelector('img')).toBeNull();
    expect(invalidContainer.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('img')).not.toBeNull();
  });

  it('returns null when showDefaultWhenEmpty is false and image fails or is absent', () => {
    const { container } = render(
      <Avatar user={makeUser({ avatar: '/images/404.png' })} showDefaultWhenEmpty={false} />,
    );
    fireEvent.error(screen.getByRole('img'));
    expect(container.firstChild).toBeNull();
  });
});
