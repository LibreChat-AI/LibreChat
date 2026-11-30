import React from 'react';
import { mainTextareaId } from '@librechat/chat';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import DeleteDialog from '../DeleteDialog';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, deleteMessage: jest.fn() } };
});
const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useLocalize: () => (key: string) => key,
  useToastContext: () => ({ showToast: mockToast }),
}));

it('promotes children optimistically and restores only its own changes after failure', async () => {
  const cache = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const key = [QueryKeys.messages, 'chat'];
  const selected = { messageId: 'target', parentMessageId: 'root' };
  const child = { messageId: 'child', parentMessageId: 'target' };
  const incoming = { messageId: 'incoming', parentMessageId: 'child' };
  cache.setQueryData(key, [selected, child]);
  let reject: (error: Error) => void = () => {};
  const request = jest.mocked(dataService.deleteMessage).mockImplementation(
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  try {
    function Conversation() {
      const [open, setOpen] = React.useState(true);
      return (
        <>
          <textarea id={mainTextareaId} aria-label="Message" />
          {open && (
            <DeleteDialog
              conversation={{ conversationId: 'chat' } as TConversation}
              messageId="target"
              triggerRef={{ current: null }}
              onClose={() => setOpen(false)}
            />
          )}
        </>
      );
    }
    render(
      <QueryClientProvider client={cache}>
        <Conversation />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_delete' }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith({ conversationId: 'chat', messageId: 'target' }),
    );
    expect(cache.getQueryData(key)).toEqual([{ ...child, parentMessageId: 'root' }]);
    cache.setQueryData(key, [{ ...child, parentMessageId: 'root' }, incoming]);
    reject(new Error('offline'));
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(cache.getQueryData(key)).toEqual([selected, child, incoming]);
    expect(cache.getQueryState(key)?.isInvalidated).toBe(true);
    expect(screen.getByRole('textbox')).toHaveFocus();
  } finally {
    request.mockReset();
    cache.clear();
  }
});

it('refuses confirmation if the conversation became active after the dialog opened', () => {
  const cache = new QueryClient();
  const onClose = jest.fn();
  render(
    <QueryClientProvider client={cache}>
      <DeleteDialog
        conversation={{ conversationId: 'chat' } as TConversation}
        messageId="target"
        triggerRef={{ current: null }}
        onClose={onClose}
      />
    </QueryClientProvider>,
  );
  cache.setQueryData([QueryKeys.activeJobs], { activeJobIds: ['chat'] });
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_delete' }));
  expect(dataService.deleteMessage).not.toHaveBeenCalled();
  expect(mockToast).toHaveBeenCalledWith({
    message: 'com_ui_delete_message_busy',
    status: 'error',
  });
  expect(onClose).toHaveBeenCalledTimes(1);
  cache.clear();
});

it('keeps a second deletion from capturing an optimistic parent while the first is pending', async () => {
  const cache = new QueryClient();
  let finish!: () => void;
  const first = cache.getMutationCache().build(cache, {
    mutationKey: [MutationKeys.deleteMessage, 'chat'],
    mutationFn: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  });
  const pending = first.execute();
  const onClose = jest.fn();
  try {
    await waitFor(() => expect(finish).toBeDefined());
    render(
      <QueryClientProvider client={cache}>
        <DeleteDialog
          conversation={{ conversationId: 'chat' } as TConversation}
          messageId="child"
          triggerRef={{ current: null }}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_delete' }));
    expect(dataService.deleteMessage).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    finish();
    await pending;
    cache.clear();
  }
});
