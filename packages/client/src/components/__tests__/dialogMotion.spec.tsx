import React from 'react';
import '@testing-library/jest-dom';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  Dialog,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  useDialogDepth,
  OGDialogContent,
  OGDialogDescription,
} from '../OriginalDialog';

describe('OGDialog motion and reduced-motion classes', () => {
  it('keeps bare content opted out of default surface and motion classes while keeping overlay reduced-motion safe', () => {
    render(
      <OGDialog open={true}>
        <OGDialogContent bare showCloseButton={false}>
          <OGDialogTitle>Custom morph</OGDialogTitle>
          <OGDialogDescription>Caller owns motion</OGDialogDescription>
        </OGDialogContent>
      </OGDialog>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Custom morph' });
    const overlay = dialog.previousElementSibling as HTMLElement;

    expect(dialog).not.toHaveClass('motion-safe:data-[state=open]:animate-in');
    expect(overlay).toHaveClass('motion-reduce:animate-none');
  });

  it('preserves Dialog root wrapper depth context and triggerRef focus restoration for custom Radix consumers', () => {
    jest.useFakeTimers();
    const DepthProbe = () => <span data-testid="depth">{useDialogDepth()}</span>;

    function PreviewConsumer() {
      const [open, setOpen] = React.useState(false);
      const triggerRef = React.useRef<HTMLButtonElement>(null);

      return (
        <OGDialog open={true}>
          <OGDialogContent>
            <OGDialogTitle>Outer files</OGDialogTitle>
            <OGDialogDescription>File manager</OGDialogDescription>
            <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
              Open preview
            </button>
            <Dialog open={open} onOpenChange={setOpen} triggerRef={triggerRef}>
              <DialogPrimitive.Portal>
                <DialogPrimitive.Overlay />
                <DialogPrimitive.Content aria-describedby={undefined}>
                  <DialogPrimitive.Title>Image preview</DialogPrimitive.Title>
                  <DepthProbe />
                  <OGDialogClose asChild>
                    <button type="button">Close preview</button>
                  </OGDialogClose>
                </DialogPrimitive.Content>
              </DialogPrimitive.Portal>
            </Dialog>
          </OGDialogContent>
        </OGDialog>
      );
    }

    try {
      render(<PreviewConsumer />);
      fireEvent.click(screen.getByRole('button', { name: 'Open preview' }));
      expect(screen.getByTestId('depth')).toHaveTextContent('2');

      fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
      act(() => {
        jest.runAllTimers();
      });

      expect(screen.queryByRole('dialog', { name: 'Image preview' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Open preview' })).toHaveFocus();
    } finally {
      jest.useRealTimers();
    }
  });
});
