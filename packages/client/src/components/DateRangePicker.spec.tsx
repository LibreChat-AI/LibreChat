import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { DateRangePicker } from './DateRangePicker';

const labels = {
  trigger: 'Choose dates',
  apply: 'Apply',
  cancel: 'Cancel',
  previous: 'Previous month',
  next: 'Next month',
  pickStart: 'Pick a start date',
  pickEnd: 'Pick an end date',
};

const day = (date: Date) =>
  screen.getByRole('button', {
    name: new Intl.DateTimeFormat('en-US', { dateStyle: 'full' }).format(date),
  });

describe('DateRangePicker', () => {
  const today = new Date(2026, 11, 8);

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(2026, 11, 8, 15, 0) });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('applies two picked days as a whole-day range, and holds back days past the limits', () => {
    const onApply = jest.fn();
    render(
      <DateRangePicker onApply={onApply} locale="en-US" labels={labels} max={today} maxDays={7} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));

    expect(day(new Date(2026, 11, 9))).toBeDisabled();
    fireEvent.click(day(new Date(2026, 11, 2)));
    /** Seven days counting both ends: the 8th is the last one the start allows. */
    expect(day(new Date(2026, 10, 25))).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();

    fireEvent.click(day(new Date(2026, 11, 5)));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(onApply).toHaveBeenCalledWith({
      start: new Date(2026, 11, 2),
      end: new Date(2026, 11, 5, 23, 59, 59, 999),
    });
    expect(screen.queryByRole('button', { name: 'Apply' })).not.toBeInTheDocument();
  });

  it('stops the range preview at the last day it may reach and never bands an unavailable day', () => {
    render(
      <DateRangePicker
        onApply={jest.fn()}
        locale="en-US"
        labels={labels}
        min={new Date(2026, 10, 3)}
        max={today}
        maxDays={7}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));
    const cell = (date: Date) => day(date).closest('[role="gridcell"]') as HTMLElement;

    expect(day(new Date(2026, 10, 2))).toBeDisabled();
    fireEvent.click(day(new Date(2026, 10, 20)));
    /** The pointer rests on a day a week past the reach of a seven-day range. */
    fireEvent.mouseOver(cell(new Date(2026, 11, 3)));

    expect(cell(new Date(2026, 10, 26))).toHaveAttribute('aria-selected', 'true');
    expect(cell(new Date(2026, 10, 27))).toHaveAttribute('aria-selected', 'false');
    expect(day(new Date(2026, 10, 27))).toBeDisabled();
    fireEvent.click(day(new Date(2026, 10, 27)));
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('keeps one day reachable with Tab after the month buttons move the focused day out of view', () => {
    render(<DateRangePicker onApply={jest.fn()} locale="en-US" labels={labels} max={today} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));

    /** Two months showing, so two steps back leave the focused day behind. */
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }));

    const tabbable = screen
      .getAllByRole('gridcell')
      .flatMap((cell) => Array.from(cell.querySelectorAll('button[tabindex="0"]')));
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]).toBe(day(new Date(2026, 8, 1)));
  });

  it('opens on the last month that can be picked when every later day is out of reach', () => {
    render(
      <DateRangePicker
        onApply={jest.fn()}
        locale="en-US"
        labels={labels}
        min={new Date(2026, 4, 1)}
        max={new Date(2026, 5, 20)}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));

    expect(day(new Date(2026, 5, 20))).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next month' })).toBeDisabled();
  });

  it('stops the month buttons where no day is left to pick for the range end', () => {
    render(
      <DateRangePicker
        onApply={jest.fn()}
        locale="en-US"
        labels={labels}
        max={today}
        maxDays={7}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));
    fireEvent.click(day(new Date(2026, 11, 2)));

    /** November and December are showing; October holds no day within a week of the start. */
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeDisabled();
    fireEvent.click(day(new Date(2026, 11, 5)));
    expect(screen.getByRole('button', { name: 'Previous month' })).toBeEnabled();
  });

  it('moves the Tab stop to a day that can still be picked when the bounds change', () => {
    const props = { onApply: jest.fn(), locale: 'en-US', labels };
    const { rerender } = render(<DateRangePicker {...props} max={today} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));
    expect(day(today)).toHaveAttribute('tabindex', '0');

    const tabbable = () =>
      screen
        .getAllByRole('gridcell')
        .flatMap((cell) => Array.from(cell.querySelectorAll('button[tabindex="0"]')));
    rerender(<DateRangePicker {...props} max={new Date(2026, 10, 30)} />);
    expect(tabbable()).toHaveLength(1);
    expect(tabbable()[0]).toBeEnabled();

    /** Far enough back that neither the shown months nor their neighbours hold a day. */
    rerender(<DateRangePicker {...props} max={new Date(2026, 7, 31)} />);
    expect(tabbable()).toEqual([day(new Date(2026, 7, 31))]);
  });

  it('holds back Apply when new limits rule out the range already picked', () => {
    const props = { onApply: jest.fn(), locale: 'en-US', labels };
    const { rerender } = render(<DateRangePicker {...props} max={today} maxDays={30} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));
    fireEvent.click(day(new Date(2026, 11, 1)));
    fireEvent.click(day(new Date(2026, 11, 8)));
    expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled();

    rerender(<DateRangePicker {...props} max={today} maxDays={7} />);
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
  });

  it('clears a start that new limits rule out so another can be picked', () => {
    const props = { onApply: jest.fn(), locale: 'en-US', labels, maxDays: 7 };
    const { rerender } = render(<DateRangePicker {...props} max={today} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose dates' }));
    fireEvent.click(day(today));

    rerender(<DateRangePicker {...props} max={new Date(2026, 10, 30)} />);
    expect(screen.getByText('Pick a start date')).toBeInTheDocument();
    expect(day(new Date(2026, 10, 20))).toBeEnabled();
  });
});
