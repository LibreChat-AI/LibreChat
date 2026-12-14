/**
 * @jest-environment jsdom
 */
import React from 'react';
import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import ImagePreview from '../ImagePreview';

jest.mock(
  '@librechat/client',
  () => ({
    cn: (...classes: string[]) => classes.filter(Boolean).join(' '),
    Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
    useLocalize: () => (key: string) => key,
  }),
  { virtual: true },
);

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, resolveAppUrl: (url?: string) => actual.resolveAppUrl(url, '/sub') };
});

describe('ImagePreview under a subpath deployment', () => {
  test('resolves a root-relative url', () => {
    const { container } = render(<ImagePreview url="/images/u1/a.png" />);

    expect(container.querySelector('img')).toHaveAttribute('src', '/sub/images/u1/a.png');
  });

  test('leaves blob and data sources untouched', () => {
    const { container } = render(<ImagePreview url="blob:http://localhost/abc" />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:http://localhost/abc');

    const base64 = render(<ImagePreview imageBase64="data:image/png;base64,AAAA" />);
    expect(base64.container.querySelector('img')).toHaveAttribute(
      'src',
      'data:image/png;base64,AAAA',
    );
  });
});
