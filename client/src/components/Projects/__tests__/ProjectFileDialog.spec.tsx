import React, { useRef, useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TChatProjectFile } from 'librechat-data-provider';
import ProjectFileDialog from '../ProjectFileDialog';

jest.mock('~/components/Chat/Messages/Content/FilePreviewDialog', () => ({
  ...jest.requireActual('~/components/Chat/Messages/Content/FilePreviewDialog'),
  __esModule: true,
  default: (props: { open: boolean; fileId?: string; projectId?: string | null }) =>
    props.open ? <div data-testid="preview">{`${props.projectId}/${props.fileId}`}</div> : null,
}));

const sampleFile: TChatProjectFile = {
  file_id: 'file-1',
  filename: 'Launch brief.pdf',
  type: 'application/pdf',
  bytes: 2_516_582,
  createdAt: '2026-12-02T10:00:00.000Z',
  availability: 'ready',
};

describe('ProjectFileDialog', () => {
  it('renders file metadata and confirms removal through a nested alert dialog', async () => {
    const onOpenChange = jest.fn();
    const onRemove = jest.fn().mockResolvedValue(true);

    render(
      <ProjectFileDialog
        projectId="project-1"
        open={true}
        onOpenChange={onOpenChange}
        file={sampleFile}
        onRemove={onRemove}
        isRemoving={false}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Launch brief.pdf' });
    expect(dialog).toHaveTextContent('PDF');
    expect(dialog).toHaveTextContent('2.4 MB');
    expect(dialog).toHaveTextContent('Dec 2');
    expect(dialog).toHaveTextContent('Ready');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

    const confirmDialog = await screen.findByRole('alertdialog');
    expect(confirmDialog).toHaveTextContent('Remove "Launch brief.pdf"?');
    expect(confirmDialog).toHaveTextContent("New messages in this project won't use it.");

    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(onRemove).toHaveBeenCalledWith('file-1'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('opens a file through the project, and offers a viewer no removal', () => {
    render(
      <ProjectFileDialog
        projectId="project-1"
        open={true}
        onOpenChange={jest.fn()}
        file={{ ...sampleFile, addedBy: 'Edgar' }}
        isRemoving={false}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Launch brief.pdf' });
    expect(dialog).toHaveTextContent('Edgar');
    expect(within(dialog).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open file' }));
    expect(screen.getByTestId('preview')).toHaveTextContent('project-1/file-1');
  });

  it('omits absent size and added date and stays open when removal fails', async () => {
    const onOpenChange = jest.fn();
    const onRemove = jest.fn().mockResolvedValue(false);

    render(
      <ProjectFileDialog
        projectId="project-1"
        open={true}
        onOpenChange={onOpenChange}
        file={{ file_id: 'file-2', availability: 'unavailable' }}
        onRemove={onRemove}
        isRemoving={false}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'file-2' });
    expect(dialog).toHaveTextContent('Unavailable');
    expect(dialog).not.toHaveTextContent('Size');
    expect(dialog).not.toHaveTextContent('Added');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(onRemove).toHaveBeenCalledWith('file-2'));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it('moves focus to the fallback instead of the removed file row after removal', async () => {
    const Harness = () => {
      const [open, setOpen] = useState(true);
      const rowRef = useRef<HTMLButtonElement>(null);
      const addRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={rowRef} data-testid="row" />
          <button ref={addRef} data-testid="add" />
          <ProjectFileDialog
            projectId="project-1"
            open={open}
            onOpenChange={setOpen}
            file={sampleFile}
            onRemove={jest.fn().mockResolvedValue(true)}
            isRemoving={false}
            triggerRef={rowRef}
            fallbackTriggerRef={addRef}
          />
        </>
      );
    };
    render(<Harness />);

    const dialog = screen.getByRole('dialog', { name: 'Launch brief.pdf' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    const confirmDialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Remove' }));

    await waitFor(() => expect(screen.getByTestId('add')).toHaveFocus());
  });
});
