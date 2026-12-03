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
});
