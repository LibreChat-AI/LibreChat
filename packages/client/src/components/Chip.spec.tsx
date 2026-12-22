import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { Chip } from './Chip';

describe('Chip', () => {
  it('renders an outline tone that stands apart from a surface-secondary card', () => {
    render(<Chip tone="outline">Step</Chip>);

    const chip = screen.getByText('Step').parentElement;
    expect(chip).toHaveClass('border-border-medium', 'bg-surface-primary', 'text-text-primary');
    // Not the card's own background, which made the chip vanish into it in dark mode.
    expect(chip).not.toHaveClass('bg-surface-secondary');
  });

  it('does not tint the merged tone, which would drop its dark-theme text contrast below 4.5:1', () => {
    render(<Chip tone="merged">Merged</Chip>);

    expect(screen.getByText('Merged').parentElement?.className).not.toMatch(/bg-brand-purple/);
  });

  it('stops propagation and calls the remove handler', () => {
    const onRemove = jest.fn();
    const onParentClick = jest.fn();

    render(
      <div onClick={onParentClick}>
        <Chip onRemove={onRemove} removeLabel="Remove filter">
          Filter
        </Chip>
      </div>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Remove filter' }));

    expect(onRemove).toHaveBeenCalledTimes(1);
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('uses a concentric inner radius for theme-shaped removable chips and keeps round chips circular', () => {
    const { rerender } = render(
      <Chip shape="theme" size="md" onRemove={jest.fn()} removeLabel="Remove skill">
        cloudflare-one-migrations
      </Chip>,
    );

    const chip = screen.getByText('cloudflare-one-migrations').closest('[data-chip-size]');
    const removeButton = screen.getByRole('button', { name: 'Remove skill' });
    expect(chip).toHaveAttribute('data-chip-size', 'md');
    expect(removeButton).toHaveClass('rounded-theme-control-inset', '-me-1.5');
    expect(removeButton).not.toHaveClass('rounded-theme-control-round', 'rounded-full');

    rerender(
      <Chip shape="round" size="sm" onRemove={jest.fn()} removeLabel="Remove skill">
        cloudflare-one-migrations
      </Chip>,
    );
    expect(screen.getByRole('button', { name: 'Remove skill' })).toHaveClass(
      'rounded-full',
      '-me-1',
    );
  });
});
