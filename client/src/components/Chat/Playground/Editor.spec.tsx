import { fireEvent, render, screen } from '@testing-library/react';
import Editor from './Editor';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
}));

const props = {
  draft: { role: 'user' as const, text: 'Walk north' },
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

it('explains a refused insert and blocks saving', () => {
  render(<Editor {...props} reason="History is locked." />);
  expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('History is locked.');
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 's', ctrlKey: true });
  expect(props.onSave).not.toHaveBeenCalled();
});
