import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from 'test/layout-test-utils';
import AccountSettings from '../AccountSettings';
import Settings from '../Settings';

/** The first test loads the whole Settings dialog on demand, and may wait 15 seconds for it. */
jest.setTimeout(20000);

/** The menu item that opens Settings is gone by the time the dialog closes, so focus has to go to
 *  the account button instead of falling to the page. */
describe('focus after Settings closes', () => {
  it.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    [
      'the close button',
      () => userEvent.click(screen.getByRole('button', { name: 'Close settings' })),
    ],
  ])('returns to the account button with %s', async (_way, close) => {
    render(
      <>
        <AccountSettings />
        <Settings />
      </>,
    );
    const account = screen.getByRole('button', { name: 'Account settings' });
    await userEvent.click(account);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Settings' }));
    await screen.findByRole('dialog', { name: 'Settings' }, { timeout: 15000 });

    await close();

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(account).toHaveFocus());
  });
});
