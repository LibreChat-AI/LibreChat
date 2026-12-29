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
    expect(screen.getByRole('status')).toHaveTextContent('49');
    act(() => field.focus());
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(field).toHaveValue('48');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('disables the input and both controls together', () => {
    render(<InputNumber disabled defaultValue={1} aria-label="Amount" />);
    expect(screen.getByLabelText('Amount')).toBeDisabled();
    for (const button of screen.getAllByRole('button')) {
      expect(button).toBeDisabled();
    }
  });
});
