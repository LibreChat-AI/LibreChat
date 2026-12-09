import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { BarChart } from './BarChart';

const chart = (categories: string[]) => (
  <BarChart
    categories={categories}
    series={[{ id: 'now', label: 'This period', values: categories.map(() => 1), tone: 'primary' }]}
    label="Messages"
    format={String}
    axisFormat={String}
  />
);

describe('BarChart', () => {
  it('keeps the slider and tooltip on a column that still exists when the categories shrink', () => {
    const { rerender } = render(chart(['Mon', 'Tue', 'Wed']));
    const slider = screen.getByRole('slider', { name: 'Messages' });
    fireEvent.focus(slider);
    expect(slider).toHaveAttribute('aria-valuenow', '2');

    rerender(chart(['Mon']));
    expect(slider).toHaveAttribute('aria-valuenow', '0');
    expect(slider).toHaveAttribute('aria-valuemax', '0');

    fireEvent.blur(slider);
    fireEvent.focus(slider);
    expect(slider).toHaveAttribute('aria-valuetext', expect.stringContaining('Mon'));
    const tooltip = document.getElementById(slider.getAttribute('aria-describedby') ?? '');
    expect(tooltip).toHaveTextContent('Mon');
  });

  it('stays at the first value when there are no columns to move between', () => {
    render(chart([]));
    const slider = screen.getByRole('slider', { name: 'Messages' });
    fireEvent.focus(slider);
    fireEvent.keyDown(slider, { key: 'End' });
    expect(slider).toHaveAttribute('aria-valuenow', '0');
  });
});
