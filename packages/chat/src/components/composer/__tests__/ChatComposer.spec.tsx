/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent } from '@testing-library/react';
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
