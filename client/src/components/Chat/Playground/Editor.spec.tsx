import { fireEvent, render, screen } from '@testing-library/react';
import Editor from './Editor';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));

const props = {
  draft: { role: 'user' as const, text: 'Walk north' },
  replies: 2,
  correcting: false,
  saving: false,
  onChange: jest.fn(),
  onSave: jest.fn(),
  onCancel: jest.fn(),
};

it('opens with focus on content and supports choosing an assistant turn with the keyboard', () => {
  render(<Editor {...props} />);
  expect(screen.getByRole('textbox')).toHaveFocus();
  fireEvent.keyDown(screen.getByRole('radio', { name: 'com_ui_user' }), { key: 'ArrowRight' });
  expect(props.onChange).toHaveBeenCalledWith({ role: 'assistant', text: 'Walk north' });
});

it('explains a refused correction and blocks both click and form submission', () => {
  render(<Editor {...props} correcting reason="Remove the message from shared links." />);
  expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Remove the message from shared links.');
  fireEvent.submit(screen.getByRole('form'));
  expect(props.onSave).not.toHaveBeenCalled();
});
