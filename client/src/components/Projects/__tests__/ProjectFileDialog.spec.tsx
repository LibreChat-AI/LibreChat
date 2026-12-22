import { useRef, useState } from 'react';
import { Button } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '@testing-library/react';
import ProjectFileDialog from '../ProjectFileDialog';

it('keeps a failed removal open for retry and returns focus to Add after confirmation', async () => {
  const user = userEvent.setup();
  const addLabel = 'Add';
  const deleteLabel = 'Delete brief.pdf';
  let failed = true;
  function Files() {
    const [attached, setAttached] = useState(true);
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const add = useRef<HTMLButtonElement>(null);
    return (
      <>
        <Button type="button" ref={add}>
          {addLabel}
        </Button>
        {attached && (
          <Button type="button" ref={trigger} onClick={() => setOpen(true)}>
            {deleteLabel}
          </Button>
        )}
        {open && (
          <ProjectFileDialog
            file={{ file_id: 'brief', filename: 'brief.pdf', availability: 'ready' }}
            onClose={() => setOpen(false)}
            onRemove={async (id) => {
              if (failed || id !== 'brief') return false;
              setAttached(false);
              return true;
            }}
            isRemoving={false}
            triggerRef={trigger}
            fallbackTriggerRef={add}
          />
        )}
      </>
    );
  }
  render(<Files />);
  await user.click(screen.getByRole('button', { name: deleteLabel }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Remove "brief.pdf"?' });
  const confirm = within(dialog).getByRole('button', { name: 'Remove' });
  await user.click(confirm);
  expect(dialog).toBeVisible();
  failed = false;
  await user.click(confirm);
  await waitFor(() => expect(screen.getByRole('button', { name: addLabel })).toHaveFocus());
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByRole('button', { name: deleteLabel })).toBeNull();
});
