import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { IconButton } from './IconButton';

describe('IconButton', () => {
  it('provides an accessible name and a safe default button type', () => {
    render(<IconButton label="Open menu">menu</IconButton>);

    expect(screen.getByRole('button', { name: 'Open menu' })).toHaveAttribute('type', 'button');
  });

  it('allows semantic variants and consumer class names', () => {
    render(
      <IconButton label="Delete" variant="destructive" size="sm" className="custom-class">
        delete
      </IconButton>,
    );

    const button = screen.getByRole('button', { name: 'Delete' });
    expect(button).toHaveClass(
      'bg-surface-destructive',
      'size-theme-icon-button-sm',
      'custom-class',
    );
  });

  it.each(['xs', 'sm', 'md', 'lg', 'theme'] as const)(
    'holds the target floor for size %s @scenario:icon-button-floor',
    (size) => {
      render(<IconButton label="Add" size={size} />);
      expect(screen.getByRole('button', { name: 'Add' })).toHaveClass(
        'min-h-theme-target',
        'min-w-theme-target',
      );
    },
  );

  it('exposes theme-owned shape and control sizing', () => {
    render(
      <IconButton label="Theme control" size="theme" shape="theme">
        menu
      </IconButton>,
    );

    expect(screen.getByRole('button', { name: 'Theme control' })).toHaveClass(
      'size-theme-control',
      'rounded-theme-control-round',
    );
  });

  it('offers the theme control corner between square and round', () => {
    render(
      <IconButton label="Soft" size="lg" shape="control">
        soft
      </IconButton>,
    );

    const button = screen.getByRole('button', { name: 'Soft' });
    expect(button).toHaveClass('size-theme-button', 'rounded-theme-control');
    expect(button).not.toHaveClass('rounded-full');
  });

  it('uses the composer corner and contrasting glyphs for submit buttons', () => {
    render(
      <IconButton label="Stop" variant="submit" size="theme" shape="composer">
        stop
      </IconButton>,
    );

    const button = screen.getByRole('button', { name: 'Stop' });
    expect(button).toHaveClass('bg-surface-inverted', 'text-text-inverted');
    expect(button).not.toHaveClass('text-text-primary', 'bg-text-primary');
    expect(button).toHaveClass('rounded-theme-composer-action');
    expect(button).not.toHaveClass('rounded-theme-control-round');
  });
});
