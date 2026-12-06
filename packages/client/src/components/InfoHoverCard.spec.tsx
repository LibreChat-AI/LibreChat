import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from './OriginalDialog';
import InfoHoverCard from './InfoHoverCard';

function touchTap(element: HTMLElement) {
  const down = new Event('pointerdown', { bubbles: true, cancelable: true });
  Object.defineProperty(down, 'pointerType', { value: 'touch' });
  fireEvent(element, down);
  fireEvent.click(element);
}

describe('InfoHoverCard', () => {
  it('opens on focus, exposes accessible name without duplicating description, and closes on blur', () => {
    render(<InfoHoverCard text="Helpful hint" />);

    const trigger = screen.getByRole('button', { name: 'Helpful hint' });
    expect(trigger).toHaveClass('size-6', 'rounded-md');
    expect(trigger).not.toHaveAttribute('aria-describedby');

    fireEvent.focus(trigger);
    expect(screen.getByText('Helpful hint')).toBeVisible();
    expect(trigger).not.toHaveAttribute('aria-describedby');

    fireEvent.blur(trigger);
    expect(screen.queryByText('Helpful hint')).not.toBeInTheDocument();
  });

  it('wires aria-describedby when label is distinct from hint text', () => {
    render(<InfoHoverCard label="More info" text="Detailed explanation" />);

    const trigger = screen.getByRole('button', { name: 'More info' });
    expect(trigger).not.toHaveAttribute('aria-describedby');

    fireEvent.focus(trigger);
    const content = screen.getByText('Detailed explanation');
    expect(content).toBeVisible();

    const describedBy = trigger.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)).toContainElement(content);
  });

  it('clears pointer state on cancel so subsequent keyboard activation toggles cleanly', () => {
    render(<InfoHoverCard text="Toggle hint" />);

    const trigger = screen.getByRole('button', { name: 'Toggle hint' });
    fireEvent.focus(trigger);
    expect(screen.getByText('Toggle hint')).toBeVisible();

    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(down, 'pointerType', { value: 'mouse' });
    fireEvent(trigger, down);
    fireEvent.pointerCancel(trigger);

    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(trigger);
    expect(screen.queryByText('Toggle hint')).not.toBeInTheDocument();
  });

  it('opens on touch tap, toggles closed on a second tap, and closes on outside tap', () => {
    render(
      <div>
        <InfoHoverCard text="Touch hint" />
        <button type="button">Outside</button>
      </div>,
    );

    const trigger = screen.getByRole('button', { name: 'Touch hint' });

    touchTap(trigger);
    expect(screen.getByText('Touch hint')).toBeVisible();

    touchTap(trigger);
    expect(screen.queryByText('Touch hint')).not.toBeInTheDocument();

    touchTap(trigger);
    expect(screen.getByText('Touch hint')).toBeVisible();

    touchTap(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByText('Touch hint')).not.toBeInTheDocument();
  });

  it('opens and stays open when clicked with a mouse', () => {
    render(<InfoHoverCard text="Click hint" />);

    const trigger = screen.getByRole('button', { name: 'Click hint' });
    const down = new Event('pointerdown', { bubbles: true, cancelable: true });
    Object.defineProperty(down, 'pointerType', { value: 'mouse' });
    fireEvent(trigger, down);
    fireEvent.focus(trigger);
    fireEvent.click(trigger);

    expect(screen.getByText('Click hint')).toBeVisible();
  });

  it('dismisses on Escape without closing a parent dialog', () => {
    const onOpenChange = jest.fn();
    render(
      <OGDialog open onOpenChange={onOpenChange}>
        <OGDialogContent aria-describedby={undefined}>
          <OGDialogTitle>Settings</OGDialogTitle>
          <InfoHoverCard text="Dialog hint" />
        </OGDialogContent>
      </OGDialog>,
    );

    const trigger = screen.getByRole('button', { name: 'Dialog hint' });
    fireEvent.focus(trigger);
    expect(screen.getByText('Dialog hint')).toBeVisible();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByText('Dialog hint')).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('renders rich content with an explicit accessible label', () => {
    render(
      <InfoHoverCard
        label="More info"
        content={
          <>
            <p>First paragraph</p>
            <p>Second paragraph</p>
          </>
        }
      />,
    );

    const trigger = screen.getByRole('button', { name: 'More info' });
    fireEvent.focus(trigger);
    expect(screen.getByText('First paragraph')).toBeVisible();
    expect(screen.getByText('Second paragraph')).toBeVisible();
  });

  it('does not open when disabled', () => {
    render(<InfoHoverCard text="Disabled hint" disabled />);

    const trigger = screen.getByRole('button', { name: 'Disabled hint' });
    expect(trigger).toBeDisabled();
    fireEvent.focus(trigger);
    fireEvent.click(trigger);
    expect(screen.queryByText('Disabled hint')).not.toBeInTheDocument();
  });

  it('preserves custom trigger children without forcing the icon box size', () => {
    render(
      <InfoHoverCard text="Delivered">
        <span>Delivered</span>
      </InfoHoverCard>,
    );

    const trigger = screen.getByRole('button', { name: 'Delivered' });
    expect(trigger).not.toHaveClass('size-6');
    expect(trigger).toHaveTextContent('Delivered');
  });
});
