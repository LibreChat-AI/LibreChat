import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import More from '../More';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('More', () => {
  it('renders an item that opens a dialog as a button, and leaves other items as they are', async () => {
    render(
      <More
        items={[
          { label: 'Delete', hideOnClick: false, onClick: jest.fn() },
          { label: 'Discard', onClick: jest.fn() },
        ]}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_more_options' }));
    expect((await screen.findByRole('menuitem', { name: 'Delete' })).tagName).toBe('BUTTON');
    expect(screen.getByRole('menuitem', { name: 'Discard' }).tagName).not.toBe('BUTTON');
  });
});
