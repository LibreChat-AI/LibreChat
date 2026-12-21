import React from 'react';
import { render } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import CustomIcon from './CustomIcon';
import Avatar from './Avatar';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, resolveAppUrl: (url?: string | null) => actual.resolveAppUrl(url, '/sub') };
});

const renderAvatarSrc = (avatar: string) => {
  const user = { id: '1', name: 'Ada', username: 'ada', avatar } as TUser;
  const { container } = render(<Avatar user={user} />);
  return container.querySelector('img')?.getAttribute('src');
};

describe('Avatar under a path prefix', () => {
  it('prefixes a stored root-relative avatar', () => {
    expect(renderAvatarSrc('/images/u/a.png?manual=true')).toBe('/sub/images/u/a.png?manual=true');
  });

  it.each(['https://cdn.example.com/a.png', 'data:image/png;base64,AAAA'])(
    'leaves %s unchanged',
    (avatar) => {
      expect(renderAvatarSrc(avatar)).toBe(avatar);
    },
  );
});

describe('CustomIcon under a path prefix', () => {
  it('prefixes root-relative raster and monochrome mask icons', () => {
    const raster = render(<CustomIcon src="/assets/logo.png" alt="Logo" />);
    expect(raster.container.querySelector('img')).toHaveAttribute('src', '/sub/assets/logo.png');

    const masked = render(<CustomIcon src="/assets/glyph.svg" alt="" monochrome />);
    expect(
      masked.container.querySelector('span')?.style.getPropertyValue('--custom-icon-mask'),
    ).toBe('url("/sub/assets/glyph.svg")');
  });
});
