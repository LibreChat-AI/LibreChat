import React from 'react';
import { RecoilRoot } from 'recoil';
import { useForm } from 'react-hook-form';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/extend-expect';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TPromptGroup } from 'librechat-data-provider';
import type { ChatFormValues } from '~/common';
import { ChatContext, ChatFormProvider, AddedChatContext } from '~/Providers';
import VariableDialog from '../../dialogs/VariableDialog';
import { AuthContext } from '~/hooks/AuthContext';
import VariableForm from '../VariableForm';
import store from '~/store';

const group = {
  _id: 'group-1',
  name: 'Greet',
  productionPrompt: { prompt: 'Greet {{name}}' },
} as unknown as TPromptGroup;

const ask = jest.fn();

/* The usage count is the one request the form makes itself. */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      recordPromptGroupUsage: jest.fn().mockResolvedValue({ numberOfGenerations: 1 }),
    },
  };
});

function Chat({ children }: { children: React.ReactNode }) {
  const methods = useForm<ChatFormValues>({ defaultValues: { text: '' } });
  const chat = { ask, index: 0, getMessages: () => [], setMessages: jest.fn() };
  return (
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot initializeState={({ set }) => set(store.autoSendPrompts, true)}>
        <AuthContext.Provider value={{ user: { id: 'user-1' } } as never}>
          <ChatContext.Provider value={chat as never}>
            <AddedChatContext.Provider value={{} as never}>
              <ChatFormProvider {...methods}>{children}</ChatFormProvider>
            </AddedChatContext.Provider>
          </ChatContext.Provider>
        </AuthContext.Provider>
      </RecoilRoot>
    </QueryClientProvider>
  );
}

describe('VariableForm keyboard', () => {
  it('sends on Enter, but not on Shift+Enter, IME composition or a held key', async () => {
    const onClose = jest.fn();
    render(<VariableForm group={group} onClose={onClose} enterToSend />, { wrapper: Chat });
    const field = screen.getByRole('textbox');
    fireEvent.change(field, { target: { value: 'Ada' } });

    expect(fireEvent.keyDown(field, { key: 'Enter', shiftKey: true })).toBe(true);
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(field, { key: 'Enter', repeat: true });
    fireEvent.keyDown(field, { key: 'Enter' });

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(ask.mock.calls.map(([message]) => message)).toEqual([{ text: 'Greet Ada' }]);

    /* Still held once the dialog is gone, the key must not reach whatever takes focus. */
    expect(fireEvent.keyDown(document.body, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(document.body, { key: 'Enter' })).toBe(true);
  });
});

it('keeps entered prompt variables on an outside click until the fields are cleared', async () => {
  function Prompt() {
    const [open, setOpen] = React.useState(true);
    return <VariableDialog open={open} group={group} onClose={() => setOpen(false)} />;
  }

  const user = userEvent.setup();
  render(<Prompt />, { wrapper: Chat });
  const field = screen.getByRole('textbox', { name: 'name' });
  await user.type(field, 'Ada');
  fireEvent.pointerDown(document.body);
  expect(screen.getByRole('textbox', { name: 'name' })).toHaveValue('Ada');

  await user.clear(field);
  fireEvent.pointerDown(document.body);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});
