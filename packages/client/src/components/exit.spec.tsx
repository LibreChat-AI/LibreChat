import * as React from 'react';
import { act, render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from './OriginalDialog';

const Parent = ({ shown }: { shown: boolean }) =>
  shown ? (
    <OGDialog open>
      <OGDialogContent>
        <OGDialogTitle>Held title</OGDialogTitle>
      </OGDialogContent>
    </OGDialog>
  ) : null;

describe('dialog exit when the parent stops rendering it', () => {
  let finish: () => void;

  beforeEach(() => {
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value: () => [{ finished }],
    });
  });

  afterEach(() => {
    delete (Element.prototype as { getAnimations?: unknown }).getAnimations;
  });

  it('keeps an inert, closed copy until the exit animation finishes', async () => {
    const { rerender } = render(<Parent shown />);
    expect(screen.getByRole('dialog')).toHaveAttribute('data-state', 'open');

    await act(async () => {
      rerender(<Parent shown={false} />);
    });

    const held = document.body.querySelector('[data-state="closed"]');
    expect(held).not.toBeNull();
    expect(held).toHaveAttribute('inert');
    expect(held).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('dialog')).toBeNull();

    await act(async () => {
      finish();
    });
    expect(document.body.querySelector('[data-state]')).toBeNull();
  });

  it('leaves nothing behind when there is no animation to wait for', async () => {
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value: () => [],
    });
    const { rerender } = render(<Parent shown />);
    await act(async () => {
      rerender(<Parent shown={false} />);
    });
    expect(document.body.querySelector('[data-state]')).toBeNull();
  });
});
