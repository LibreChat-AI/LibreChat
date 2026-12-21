import React from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  AlertDialog,
  AlertDialogTitle,
  AlertDialogContent,
  AlertDialogDescription,
} from '../AlertDialog';
import { OGDialog, OGDialogTitle, OGDialogContent, OGDialogDescription } from '../OriginalDialog';

const z = (element: Element) => Number((element as HTMLElement).style.zIndex);
const scrimOf = (content: Element) => content.previousElementSibling as HTMLElement;

describe('stacked dialogs', () => {
  it('stacks sibling dialogs by the order they open, each with its own scrim, and Escape closes only the top', async () => {
    function App() {
      const [second, setSecond] = React.useState(false);
      const [confirm, setConfirm] = React.useState(false);
      return (
        <>
          <button onClick={() => setSecond(true)}>open second</button>
          <button onClick={() => setConfirm(true)}>open confirm</button>
          <OGDialog open>
            <OGDialogContent>
              <OGDialogTitle>First</OGDialogTitle>
              <OGDialogDescription>First body</OGDialogDescription>
            </OGDialogContent>
          </OGDialog>
          <OGDialog open={second} onOpenChange={setSecond}>
            <OGDialogContent>
              <OGDialogTitle>Second</OGDialogTitle>
              <OGDialogDescription>Second body</OGDialogDescription>
            </OGDialogContent>
          </OGDialog>
          <AlertDialog open={confirm} onOpenChange={setConfirm}>
            <AlertDialogContent>
              <AlertDialogTitle>Confirm</AlertDialogTitle>
              <AlertDialogDescription>Confirm body</AlertDialogDescription>
            </AlertDialogContent>
          </AlertDialog>
        </>
      );
    }
    render(<App />);
    await act(async () => {});
    act(() => screen.getByText('open second').click());
    await act(async () => {});

    const [first, second] = screen.getAllByRole('dialog', { hidden: true });
    expect(scrimOf(second)).not.toBe(scrimOf(first));
    expect(z(scrimOf(second))).toBeGreaterThan(z(first));
    expect(z(second)).toBeGreaterThan(z(scrimOf(second)));

    act(() => screen.getByText('open confirm').click());
    await act(async () => {});
    const confirm = screen.getByRole('alertdialog');
    expect(z(scrimOf(confirm))).toBeGreaterThan(z(second));

    fireEvent.keyDown(second, { key: 'Escape' });
    expect(screen.getByText('Second')).toBeInTheDocument();
    expect(screen.queryByText('Confirm')).not.toBeInTheDocument();
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(screen.queryByText('Second')).not.toBeInTheDocument();
    expect(screen.getByText('First')).toBeInTheDocument();
  });
});
