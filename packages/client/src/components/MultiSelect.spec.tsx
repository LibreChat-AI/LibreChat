import { render, screen } from '@testing-library/react';
import MultiSelect from './MultiSelect';
import { Input } from './Input';
import { Label } from './Label';

const renderSelect = (variant?: 'default' | 'field') =>
  render(
    <>
      <Label htmlFor="name" variant="secondary">
        Name
      </Label>
      <Input id="name" />
      <MultiSelect
        items={['alpha', 'beta']}
        label="Events"
        variant={variant}
        selectedValues={[]}
        setSelectedValues={() => undefined}
      />
    </>,
  );

describe('MultiSelect', () => {
  it('wears the field border, height and fill beside an Input in the field variant', () => {
    renderSelect('field');
    const trigger = screen.getByRole('combobox', { name: 'Events' });
    const input = screen.getByRole('textbox', { name: 'Name' });

    for (const control of [trigger, input]) {
      expect(control).toHaveClass('border-border-control', 'h-theme-field', 'rounded-lg', 'w-full');
    }
    expect(trigger).not.toHaveClass('bg-surface-tertiary');
    expect(trigger).not.toHaveClass('rounded-xl');
    expect(trigger).not.toHaveClass('shadow-xs');
    expect(screen.getByText('Events')).toHaveClass('text-text-secondary');
  });

  it('keeps the filled trigger by default', () => {
    renderSelect();
    const trigger = screen.getByRole('combobox', { name: 'Events' });

    expect(trigger).toHaveClass('bg-surface-tertiary', 'rounded-xl', 'shadow-xs');
    expect(trigger).not.toHaveClass('h-theme-field');
    expect(screen.getByText('Events')).toHaveClass('text-text-primary');
  });
});
