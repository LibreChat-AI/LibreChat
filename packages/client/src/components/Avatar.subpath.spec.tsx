import React from 'react';
import { render } from '@testing-library/react';
import type { TUser } from 'librechat-data-provider';
import Avatar from './Avatar';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  resolveAppUrl: (url?: string | null) =>
    url && url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/sub/')
      ? `/sub${url}`
      : url,
}));

const renderSrc = (avatar: string) => {
  const user = { id: '1', name: 'Ada', username: 'ada', avatar } as TUser;
  const { container } = render(<Avatar user={user} />);
  return container.querySelector('img')?.getAttribute('src');
};

describe('Avatar under a path prefix', () => {
  it('prefixes a stored root-relative avatar', () => {
    expect(renderSrc('/images/u/a.png?manual=true')).toBe('/sub/images/u/a.png?manual=true');
  });

  it.each(['https://cdn.example.com/a.png', 'data:image/png;base64,AAAA'])(
    'leaves %s unchanged',
    (avatar) => {
      expect(renderSrc(avatar)).toBe(avatar);
    },
  );
});
