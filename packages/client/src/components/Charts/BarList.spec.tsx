import React from 'react';
import { render, screen } from '@testing-library/react';
import { BarList } from './BarList';

describe('BarList', () => {
  it('fills the track for the largest row whatever the unit', () => {
    render(
      <BarList
        label="Spend"
        rows={[
          { id: 'a', label: 'A', value: 0.2, display: '$0.20' },
          { id: 'b', label: 'B', value: 0.1, display: '$0.10' },
        ]}
      />,
    );
    const fill = (name: string) =>
      screen.getByText(name).closest('li')?.querySelector<HTMLElement>('[style*="width"]');
    expect(fill('A')?.style.width).toBe('100%');
    expect(fill('B')?.style.width).toBe('50%');
  });
});
