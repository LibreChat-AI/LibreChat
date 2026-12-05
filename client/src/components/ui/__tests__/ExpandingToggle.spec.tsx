import { render, screen, fireEvent } from '@testing-library/react';
import ExpandingToggle from '../ExpandingToggle';

describe('ExpandingToggle', () => {
  it('is a button that reports its state and asks for the opposite on click', () => {
    const onPressedChange = jest.fn();
    render(
      <ExpandingToggle label="Use memory" pressed={false} onPressedChange={onPressedChange} />,
    );
    const button = screen.getByRole('button', { name: 'Use memory' });
    expect(button).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(button);
    expect(onPressedChange).toHaveBeenCalledWith(true);
  });

  it('does not fire while disabled', () => {
    const onPressedChange = jest.fn();
    render(
      <ExpandingToggle label="Use memory" pressed disabled onPressedChange={onPressedChange} />,
    );
    const button = screen.getByRole('button', { name: 'Use memory' });
    expect(button).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button);
    expect(onPressedChange).not.toHaveBeenCalled();
  });

  it('scopes the reveal transition to grid-template-columns and gates hover to fine pointers', () => {
    const { container } = render(
      <ExpandingToggle label="Use memory" pressed={true} onPressedChange={jest.fn()} />,
    );
    const gridWrapper = container.querySelector('span.grid[aria-hidden="true"]');
    expect(gridWrapper).not.toBeNull();
    expect(gridWrapper).toHaveClass(
      'transition-grid-cols',
      'duration-theme-normal',
      'pointer-fine:group-hover:grid-cols-[1fr]',
      'group-focus-visible:grid-cols-[1fr]',
      'motion-reduce:transition-none',
    );
    expect(gridWrapper).not.toHaveClass('transition-all', 'group-hover:grid-cols-[1fr]');

    const labelText = gridWrapper?.querySelector(':scope > span > span');
    expect(labelText).not.toBeNull();
    expect(labelText).toHaveClass(
      'transition-opacity',
      'duration-theme-normal',
      'pointer-fine:group-hover:opacity-100',
      'group-focus-visible:opacity-100',
      'motion-reduce:transition-none',
    );
    expect(labelText).not.toHaveClass('group-hover:opacity-100');
  });
});
