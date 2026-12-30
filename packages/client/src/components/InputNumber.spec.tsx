import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { InputNumber } from './InputNumber';

describe('InputNumber', () => {
  it('steps decimals exactly and respects the same bounds with keys and buttons', () => {
    render(<InputNumber aria-label="Rate" min={0.1} max={2} step={0.1} defaultValue={0.2} />);
    const field = screen.getByRole('spinbutton', { name: 'Rate' });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_increase' }));
    expect(field).toHaveValue('0.3');
    fireEvent.keyDown(field, { key: 'PageUp' });
    expect(field).toHaveValue('1.3');
    fireEvent.keyDown(field, { key: 'End' });
    expect(field).toHaveValue('2');
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(field).toHaveValue('1.9');
    fireEvent.keyDown(field, { key: 'Home' });
    expect(field).toHaveValue('0.1');
    expect(screen.getByRole('button', { name: 'com_ui_decrease' })).toBeDisabled();
  });

  it('keeps string steps and bounds exact beyond the safe integer range', () => {
    render(
      <InputNumber
        stringMode
        aria-label="Amount"
        min="9007199254740993"
        max="9007199254740993.02"
        step="0.01"
        defaultValue="9007199254740993"
      />,
    );
    const field = screen.getByRole('spinbutton');
    const increase = screen.getByRole('button', { name: 'com_ui_increase' });
    fireEvent.click(increase);
    expect(field).toHaveValue('9007199254740993.01');
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    fireEvent.blur(field);
    expect(field).toHaveValue('9007199254740993.02');
    expect(increase).toBeDisabled();
    fireEvent.keyDown(field, { key: 'PageDown' });
    expect(field).toHaveValue('9007199254740993');
  });

  it('stores the displayed precision and rounds inward at a fractional limit', () => {
    let saved: number | string | null = null;
    render(
      <InputNumber
        aria-label="Rate"
        precision={2}
        step={0.005}
        max={1.018}
        defaultValue={1}
        onChange={(value) => {
          saved = value;
        }}
      />,
    );
    const field = screen.getByRole('spinbutton');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_increase' }));
    fireEvent.keyDown(field, { key: 'End' });
    expect(field).toHaveValue('1.01');
    expect(saved).toBe(1.01);
  });

  it('keeps an empty draft and an unfinished negative value editable', () => {
    render(<InputNumber aria-label="Level" defaultValue={-45} min={-100} max={-30} />);
    const field = screen.getByRole('spinbutton');
    for (const value of ['', '-', '-60']) {
      fireEvent.change(field, { target: { value } });
      expect(field).toHaveValue(value);
    }
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    expect(field).toHaveValue('-59');
  });

  it('steps from the displayed default without focusing the text field', () => {
    render(<InputNumber aria-label="Limit" placeholder="50" />);
    const field = screen.getByRole('spinbutton');
    expect(field).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_decrease' }));
    expect(field).toHaveValue('49');
    expect(field).not.toHaveFocus();
    expect(screen.getByText('49')).toBeInTheDocument();
    act(() => field.focus());
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(field).toHaveValue('48');
    expect(screen.queryByText('49')).not.toBeInTheDocument();
  });

  it('disables the input and both controls together', () => {
    render(<InputNumber disabled defaultValue={1} aria-label="Amount" />);
    expect(screen.getByLabelText('Amount')).toBeDisabled();
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
  });
});
