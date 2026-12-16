import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { fittingTags } from './scale';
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

  it('widens the axis to fit its labels on one line and keeps the dates under the columns', () => {
    render(
      <BarChart
        categories={['Monday']}
        ticks={['Mon']}
        series={[{ id: 'now', label: 'This period', values: [0.000001], tone: 'primary' }]}
        label="Spend"
        format={String}
        axisFormat={(value) => `${value} US$`}
      />,
    );
    const axis = screen.getByText('0 US$').parentElement;
    expect(axis).toHaveClass('min-w-9', 'whitespace-nowrap');
    expect(axis).not.toHaveClass('w-9');
    const dates = screen.getByText('Mon').parentElement;
    const plot = screen.getByRole('slider', { name: 'Spend' });
    expect(dates).toHaveClass('col-start-2');
    expect(dates?.parentElement).toBe(plot.parentElement);
  });

  it('labels the last column that has a label when a later one has none', () => {
    const hours = Array.from({ length: 25 }, (_, index) => `${index}h`);
    render(
      <BarChart
        categories={hours.map((hour) => `Monday ${hour}`)}
        ticks={[...hours.slice(0, -1), '']}
        series={[{ id: 'now', label: 'This period', values: hours.map(() => 1), tone: 'primary' }]}
        label="Messages"
        format={String}
        axisFormat={String}
      />,
    );
    const shown = screen.getAllByText(/^\d+h$/).map((tick) => tick.textContent);
    expect(shown).toEqual(['3h', '8h', '13h', '18h', '23h']);
  });

  it('steps between columns with the up and down arrows as a slider does', () => {
    render(chart(['Mon', 'Tue', 'Wed']));
    const slider = screen.getByRole('slider', { name: 'Messages' });
    fireEvent.focus(slider);
    fireEvent.keyDown(slider, { key: 'ArrowDown' });
    expect(slider).toHaveAttribute('aria-valuenow', '1');
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    expect(slider).toHaveAttribute('aria-valuenow', '2');
  });

  it('tags the noted columns and reads a note with the values of its column', () => {
    render(
      <BarChart
        categories={['Mon', 'Tue', 'Wed']}
        series={[{ id: 'now', label: 'This period', values: [1, 2, 3], tone: 'primary' }]}
        notes={[null, { label: 'Version 2 saved', tag: 'v2' }, { label: 'Version 2' }]}
        label="Messages"
        format={String}
        axisFormat={String}
      />,
    );
    expect(screen.getByText('v2')).toBeInTheDocument();
    const slider = screen.getByRole('slider', { name: 'Messages' });
    fireEvent.focus(slider);
    expect(slider).toHaveAttribute('aria-valuetext', 'Wed, This period 3, Version 2');
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(slider).toHaveAttribute('aria-valuetext', 'Tue, This period 2, Version 2 saved');
    const tooltip = document.getElementById(slider.getAttribute('aria-describedby') ?? '');
    expect(tooltip).toHaveTextContent('Version 2 saved');
    expect(screen.getByRole('rowheader', { name: 'Tue, Version 2 saved' })).toBeInTheDocument();
  });
});

describe('fittingTags', () => {
  it('keeps the latest of the tags that would overlap', () => {
    expect([...fittingTags(['v1', 'v2', null, 'v3'], 10)]).toEqual([3, 1]);
  });

  it('keeps every tag while there is room, or before the chart is measured', () => {
    expect([...fittingTags(['v1', 'v2', 'v3'], 40)]).toEqual([2, 1, 0]);
    expect([...fittingTags(['v1', 'v2', 'v3'], 0)]).toEqual([2, 1, 0]);
  });
});
