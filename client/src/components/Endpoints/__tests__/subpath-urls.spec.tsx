import React from 'react';
import { CustomIcon } from '@librechat/client';
import { render } from '@testing-library/react';
import { renderAgentAvatar } from '~/utils/agents';
import { URLIcon } from '../URLIcon';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, resolveAppUrl: (url?: string | null) => actual.resolveAppUrl(url, '/sub') };
});

const srcOf = (ui: React.ReactElement) =>
  render(ui).container.querySelector('img')?.getAttribute('src');

const urls = ['https://cdn.example.com/a.png', 'data:image/png;base64,AAAA'];

describe('icon URLs under a path prefix', () => {
  it('URLIcon', () => {
    expect(srcOf(<URLIcon iconURL="/images/u/a.png" />)).toBe('/sub/images/u/a.png');
    urls.forEach((url) => expect(srcOf(<URLIcon iconURL={url} />)).toBe(url));
  });

  it('CustomIcon', () => {
    expect(srcOf(<CustomIcon src="/images/u/a.png" />)).toBe('/sub/images/u/a.png');
    urls.forEach((url) => expect(srcOf(<CustomIcon src={url} />)).toBe(url));
  });

  it('renderAgentAvatar', () => {
    const agent = { id: 'a', name: 'A', avatar: { filepath: '/images/u/a.png' } } as never;
    expect(srcOf(renderAgentAvatar(agent))).toBe('/sub/images/u/a.png');
  });
});
