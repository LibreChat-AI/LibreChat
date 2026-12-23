import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import { SourceHovercard } from '../SourceHovercard';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('source links', () => {
  it('links an http or https source', () => {
    render(<SourceHovercard source={{ link: 'http://example.com/a' }} label="Example" />);
    expect(screen.getByRole('link', { name: 'Example' })).toHaveAttribute(
      'href',
      'http://example.com/a',
    );
  });

  it.each(['javascript:void(0)', 'data:text/html,hi', 'mailto:a@example.com', '/c/new', ''])(
    'keeps the label of %p without a link',
    (link) => {
      render(<SourceHovercard source={{ link }} label="Example" />);
      expect(screen.getByText('Example')).not.toHaveAttribute('href');
      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    },
  );
});
