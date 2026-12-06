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

  it('renders semantic tone classes', () => {
    render(<Chip tone="info">Search result</Chip>);

    expect(screen.getByText('Search result').parentElement).toHaveClass(
      'bg-status-info-subtle',
      'text-status-info',
    );
  });

  it('renders the merged tone as purple text on the plain surface', () => {
    render(<Chip tone="merged">Merged</Chip>);

    const chip = screen.getByText('Merged').parentElement;
    expect(chip).toHaveClass('text-brand-purple', 'bg-transparent');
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
});
