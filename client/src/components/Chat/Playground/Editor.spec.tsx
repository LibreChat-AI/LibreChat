import { NAV_CLEARANCE } from '@librechat/chat/components';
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
  fireEvent.keyDown(screen.getByRole('radio', { name: 'com_ui_user' }), { key: 'ArrowLeft' });
  expect(props.onChange).toHaveBeenCalledWith({ role: 'assistant', text: 'Walk north' });
});

it('explains a refused insert and blocks saving', () => {
  render(<Editor {...props} reason="History is locked." />);
  expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('History is locked.');
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 's', ctrlKey: true });
  expect(props.onSave).not.toHaveBeenCalled();
});

it('inserts with Control or Command Enter and cancels with Escape', () => {
  render(<Editor {...props} />);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', metaKey: true });
  expect(props.onSave).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(props.onCancel).toHaveBeenCalledTimes(1);
});

it('keeps Insert disabled for a blank draft', () => {
  render(<Editor {...props} draft={{ role: 'user', text: '   ' }} />);
  expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
});

it('lists Assistant before User', () => {
  render(<Editor {...props} />);
  expect(screen.getAllByRole('radio').map((radio) => radio.textContent)).toEqual([
    'com_ui_assistant',
    'com_ui_user',
  ]);
});

it('keeps the navigation-rail clearance and the phone-safe field size of the message editor', () => {
  render(<Editor {...props} />);
  expect(screen.getByRole('form')).toHaveClass(...NAV_CLEARANCE.pad.split(' ').filter(Boolean));
  const textbox = screen.getByRole('textbox');
  expect(textbox.parentElement).toHaveClass('message-editor-text');
  expect(textbox).toHaveClass('px-3', 'py-theme-field-y');
});
