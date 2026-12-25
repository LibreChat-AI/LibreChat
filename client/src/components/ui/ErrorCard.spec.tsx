import { render, screen, fireEvent } from '@testing-library/react';
import ErrorCard from './ErrorCard';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

describe('ErrorCard', () => {
  it('puts the message and the action on one row', () => {
    render(<ErrorCard message="Broke" action={{ label: 'Retry', onClick: jest.fn() }} />);
    const row = screen.getByText('Broke').parentElement?.parentElement;
    expect(row).toContainElement(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('calls the action and the dismiss handler', () => {
    const onClick = jest.fn();
    const onDismiss = jest.fn();
    render(
      <ErrorCard message="Broke" action={{ label: 'Retry', onClick }} onDismiss={onDismiss} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_dismiss' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('renders no buttons without an action', () => {
    render(<ErrorCard message="Broke" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
