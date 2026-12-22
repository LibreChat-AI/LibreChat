import React from 'react';
import { RecoilRoot } from 'recoil';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TPromptGroup } from 'librechat-data-provider';
import VariableForm from '../VariableForm';

const mockSubmitPrompt = jest.fn();
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'user-1', name: 'Tester' } }),
  useLocalize: () => (key: string) => key,
  useSubmitMessage: () => ({ submitPrompt: mockSubmitPrompt }),
}));

jest.mock('~/data-provider', () => ({
  useRecordPromptUsage: () => ({ mutate: jest.fn() }),
}));

const group = {
  _id: 'group-1',
  name: 'Greet',
  productionPrompt: { prompt: 'Greet {{name}}' },
} as unknown as TPromptGroup;

describe('VariableForm keyboard', () => {
  it('submits on Enter, but not on Shift+Enter, IME composition or a held key', async () => {
    const onClose = jest.fn();
    render(<VariableForm group={group} onClose={onClose} />, { wrapper: RecoilRoot });
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Ada' } });

    expect(fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })).toBe(true);
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(field, { key: 'Enter', repeat: true });
    fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockSubmitPrompt.mock.calls).toEqual([['Greet Ada']]);
  });
});
