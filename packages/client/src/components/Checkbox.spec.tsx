import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { Checkbox } from './Checkbox';

describe('Checkbox', () => {
  it("lets a caller's corner replace the checkbox role", () => {
    render(<Checkbox aria-label="Probe" className="rounded-full" />);

    const box = screen.getByRole('checkbox', { name: 'Probe' });
    expect(box).toHaveClass('rounded-full');
    expect(box).not.toHaveClass('rounded-theme-checkbox');
  });
});

describe('Checkbox fade variant', () => {
  it('eases the check fill over 300ms and snaps under reduced motion', () => {
    render(<Checkbox aria-label="Fading" variant="fade" />);

    expect(screen.getByRole('checkbox', { name: 'Fading' })).toHaveClass(
      'transition',
      'duration-300',
      'ease-in-out',
      'motion-reduce:transition-none',
    );
  });

  it('keeps the default checkbox free of motion', () => {
    render(<Checkbox aria-label="Plain" />);

    expect(screen.getByRole('checkbox', { name: 'Plain' })).not.toHaveClass('transition');
  });
});

describe('CheckboxGlyph', () => {});
