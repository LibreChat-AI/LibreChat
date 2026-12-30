import React from 'react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { act, render, screen, waitFor } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from './OriginalDialog';

it('returns keyboard focus to the opener of a state-controlled dialog', async () => {
  const user = userEvent.setup();
  const label = 'Tools';
  function Example() {
    const [open, setOpen] = React.useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          {label}
        </button>
        <OGDialog open={open} onOpenChange={setOpen}>
          <OGDialogContent>
            <OGDialogTitle>{label}</OGDialogTitle>
          </OGDialogContent>
        </OGDialog>
      </>
    );
  }
  render(<Example />);
  const button = screen.getByRole('button', { name: label });
  button.focus();
  await act(() => user.keyboard('{Enter}'));
  await screen.findByRole('dialog');
  await act(() => user.keyboard('{Escape}'));
  await waitFor(() => expect(button).toHaveFocus());
});
