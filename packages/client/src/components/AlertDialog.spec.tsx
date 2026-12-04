import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './AlertDialog';
import { OGDialog, OGDialogContent, OGDialogDescription, OGDialogTitle } from './OriginalDialog';

describe('AlertDialog dialog depth', () => {
  it('renders its overlay and content directly above an open OGDialog without a wrapper', () => {
    render(
      <OGDialog open={true}>
        <OGDialogContent>
          <OGDialogTitle>Passkeys</OGDialogTitle>
          <OGDialogDescription>Manage passkeys</OGDialogDescription>
          <AlertDialog>
            <AlertDialogTrigger>Remove</AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogTitle>Remove passkey?</AlertDialogTitle>
              <AlertDialogDescription>This cannot be undone.</AlertDialogDescription>
            </AlertDialogContent>
          </AlertDialog>
        </OGDialogContent>
      </OGDialog>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const alertDialog = screen.getByRole('alertdialog', { name: 'Remove passkey?' });
    const overlay = alertDialog.previousElementSibling;

    expect(alertDialog.parentElement).toBe(document.body);
    expect(overlay).toHaveStyle({ zIndex: 190 });
    expect(alertDialog).toHaveStyle({ zIndex: 200 });
  });
});

describe('AlertDialog motion and reduced motion', () => {
  it('applies symmetric motion-safe enter/exit timing, reduced-motion opt-out, and no bare fade-in', () => {
    render(
      <AlertDialog open={true}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete item?</AlertDialogTitle>
            <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>,
    );

    const alertDialog = screen.getByRole('alertdialog', { name: 'Delete item?' });
    const overlay = alertDialog.previousElementSibling as HTMLElement;

    expect(overlay).toHaveClass(
      'data-[state=open]:fade-in-0',
      'data-[state=closed]:fade-out-0',
      'motion-safe:data-[state=open]:animate-in',
      'motion-safe:data-[state=closed]:animate-out',
      'motion-safe:data-[state=open]:duration-200',
      'motion-safe:data-[state=closed]:duration-150',
      'motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)]',
      'motion-reduce:animate-none',
      'data-[state=closed]:pointer-events-none!',
    );
    expect(overlay).not.toHaveClass('fade-in');

    expect(alertDialog).toHaveClass(
      'data-[state=open]:fade-in-0',
      'data-[state=closed]:fade-out-0',
      'data-[state=open]:zoom-in-95',
      'data-[state=closed]:zoom-out-95',
      'motion-safe:data-[state=open]:animate-in',
      'motion-safe:data-[state=closed]:animate-out',
      'motion-safe:data-[state=open]:duration-200',
      'motion-safe:data-[state=closed]:duration-150',
      'motion-safe:ease-[cubic-bezier(0.23,1,0.32,1)]',
      'motion-reduce:animate-none',
      'data-[state=closed]:pointer-events-none!',
    );
    expect(alertDialog).not.toHaveClass('fade-in-90');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveClass(
      'motion-reduce:transition-none',
    );
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveClass(
      'motion-reduce:transition-none',
    );
  });

  it('supports controlled close and reopen while preserving role semantics', () => {
    function Controlled() {
      const [open, setOpen] = React.useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen
          </button>
          <AlertDialog open={open} onOpenChange={setOpen}>
            <AlertDialogContent>
              <AlertDialogTitle>Confirm reset</AlertDialogTitle>
              <AlertDialogDescription>All drafts will be cleared.</AlertDialogDescription>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      );
    }

    render(<Controlled />);
    expect(screen.getByRole('alertdialog', { name: 'Confirm reset' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(screen.getByRole('alertdialog', { name: 'Confirm reset' })).toBeInTheDocument();
  });
});
