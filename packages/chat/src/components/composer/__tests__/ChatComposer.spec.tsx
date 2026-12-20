/**
 * @jest-environment jsdom
 */
import { act, render, screen, fireEvent } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ChatComposer } from '../ChatComposer';

beforeAll(initEnglish);

describe('ChatComposer', () => {
  it('offers Stop in place of Send while a turn runs and nothing is typed', () => {
    const onStop = jest.fn();
    render(<ChatComposer ready={false} onSend={jest.fn()} onStop={onStop} />);

    const stop = screen.getByTestId('composer-stop-button');
    expect(stop).toHaveAccessibleName('Stop generating');
    expect(screen.queryByTestId('composer-send-button')).not.toBeInTheDocument();
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('keeps Send when a draft is typed, and when no turn runs', () => {
    const { rerender } = render(
      <ChatComposer ready={false} onSend={jest.fn()} onStop={jest.fn()} />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Next question' } });
    expect(screen.queryByTestId('composer-stop-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer-send-button')).toBeDisabled();

    rerender(<ChatComposer ready onSend={jest.fn()} />);
    expect(screen.queryByTestId('composer-stop-button')).not.toBeInTheDocument();
    expect(screen.getByTestId('composer-send-button')).toBeEnabled();
  });
});

describe('the placeholder', () => {
  it('is absent unless given', () => {
    render(<ChatComposer ready onSend={jest.fn()} />);
    expect(screen.getByRole('textbox')).not.toHaveAttribute('placeholder');
  });

  it('follows the prop and leaves the draft and the accessible name alone', () => {
    const view = (placeholder?: string) => (
      <ChatComposer ready onSend={jest.fn()} placeholder={placeholder} />
    );
    const { rerender } = render(view('Ask anything, use @ for context'));
    const field = screen.getByRole('textbox', { name: 'Message input' });
    expect(field).toHaveAttribute('placeholder', 'Ask anything, use @ for context');
    expect(field).toHaveValue('');
    expect(screen.getByTestId('composer-send-button')).toBeDisabled();

    fireEvent.change(field, { target: { value: 'Which regions grew?' } });
    rerender(view('Ask about sales'));
    expect(screen.getByRole('textbox', { name: 'Message input' })).toBe(field);
    expect(field).toHaveAttribute('placeholder', 'Ask about sales');
    expect(field).toHaveValue('Which regions grew?');
  });
});

describe('ChatComposer while its own turn runs', () => {
  it('empties the field and shows Stop until the turn ends', async () => {
    let finish: (accepted: boolean) => void = () => undefined;
    const onSend = jest.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const onStop = jest.fn();
    render(<ChatComposer ready onSend={onSend} onStop={onStop} />);
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Which regions grew?' } });
    fireEvent.click(screen.getByTestId('composer-send-button'));

    expect(onSend).toHaveBeenCalledWith('Which regions grew?');
    expect(field).toHaveValue('');
    fireEvent.click(screen.getByTestId('composer-stop-button'));
    expect(onStop).toHaveBeenCalledTimes(1);
    await act(async () => finish(true));
    expect(field).toHaveValue('');
  });

  const thrown = () => {
    throw new Error('not sent');
  };
  it.each<[string, () => Promise<boolean>]>([
    ['is rejected', async () => false],
    ['fails', () => Promise.reject(new Error('not sent'))],
    ['cannot even be made', thrown],
  ])('puts the draft back when the turn %s', async (_how, onSend) => {
    render(<ChatComposer ready onSend={onSend} />);
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Keep me' } });
    await act(async () => fireEvent.click(screen.getByTestId('composer-send-button')));
    expect(field).toHaveValue('Keep me');
    expect(field).not.toHaveAttribute('readonly');
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});
