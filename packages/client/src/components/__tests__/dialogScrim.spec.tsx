import '@testing-library/jest-dom';
import { useState } from 'react';
import userEvent from '@testing-library/user-event';
import { render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '../OriginalDialog';

function Stack() {
  const [inner, setInner] = useState(false);
  return (
    <OGDialog open>
      <OGDialogContent>
        <OGDialogTitle>API keys</OGDialogTitle>
        <button type="button" onClick={() => setInner(true)}>
          Create key
        </button>
        <OGDialog open={inner} onOpenChange={setInner}>
          <OGDialogContent>
            <OGDialogTitle>New key</OGDialogTitle>
          </OGDialogContent>
        </OGDialog>
      </OGDialogContent>
    </OGDialog>
  );
}

const darkening = () => Array.from(document.querySelectorAll('.bg-scrim[data-state="open"]'));

/** Every open dialog drew its own scrim, so each dialog opened over another darkened the page
 *  again and the one beneath turned grey. */
describe('stacked dialog scrim', () => {
  it('darkens the page once, and the lower dialog keeps it when the top one closes', async () => {
    const user = userEvent.setup();
    render(<Stack />);
    const [lower] = darkening();
    expect(lower).toBeDefined();

    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect(screen.getByRole('dialog', { name: 'New key' })).toBeInTheDocument();
    expect(darkening()).toEqual([lower]);

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'New key' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'API keys' })).toBeInTheDocument();
    expect(darkening()).toEqual([lower]);
  });
});
