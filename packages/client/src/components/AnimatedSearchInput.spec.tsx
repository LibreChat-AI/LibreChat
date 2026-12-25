import React from 'react';
import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import AnimatedSearchInput from './AnimatedSearchInput';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('AnimatedSearchInput', () => {
  it('preserves value, placeholder, accessible name, and change events', () => {
    const onChange = jest.fn();
    render(
      <AnimatedSearchInput
        value="alpha"
        onChange={onChange}
        placeholder="Search items..."
        isSearching={false}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'com_ui_search' });
    expect(input).toHaveValue('alpha');
    expect(input).toHaveAttribute('placeholder', 'Search items...');

    fireEvent.change(input, { target: { value: 'beta' } });
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('avoids transition-all, blur layers, gradient repaint animations, and scale-0 across idle and searching states', () => {
    const { container, rerender } = render(
      <AnimatedSearchInput
        value=""
        onChange={jest.fn()}
        placeholder="Search..."
        isSearching={false}
      />,
    );

    const assertClean = () => {
      const html = container.innerHTML;
      expect(html).not.toContain('transition-all');
      expect(html).not.toContain('blur-xl');
      expect(html).not.toContain('blur-xs');
      expect(html).not.toContain('animate-gradient-x');
      expect(html).not.toContain('animate-pulse-slow');
      expect(html).not.toContain('scale-0');
    };

    assertClean();
    expect(container.querySelector('.animate-ping')).toBeNull();

    rerender(
      <AnimatedSearchInput
        value="query"
        onChange={jest.fn()}
        placeholder="Search..."
        isSearching={true}
      />,
    );

    assertClean();
    const ping = container.querySelector('.animate-ping');
    expect(ping).not.toBeNull();
    expect(ping).toHaveClass('motion-reduce:animate-none');
  });

  it('guards its focus ring, indicator scale, and transitions for reduced motion', () => {
    const { container } = render(
      <AnimatedSearchInput
        value="query"
        onChange={jest.fn()}
        placeholder="Search..."
        isSearching={false}
      />,
    );

    const input = screen.getByRole('textbox', { name: 'com_ui_search' });
    expect(input).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-focus-control');
    expect(input).toHaveClass('motion-reduce:transition-none');
    expect(container.querySelector('.scale-95')).not.toBeNull();
  });
});
