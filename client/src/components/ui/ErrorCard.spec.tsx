import { render, screen, fireEvent } from '@testing-library/react';
import ErrorCard from './ErrorCard';

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('ErrorCard', () => {
  it('calls the action and the dismiss handler', () => {
    const onClick = jest.fn();
    const onDismiss = jest.fn();
    render(
      <ErrorCard message="Broke" action={{ label: 'Retry', onClick }} onDismiss={onDismiss} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_dismiss' }));
    expect(onClick).toHaveBeenCalled();
    expect(onDismiss).toHaveBeenCalled();
  });

  it('renders no buttons without an action', () => {
    render(<ErrorCard message="Broke" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
