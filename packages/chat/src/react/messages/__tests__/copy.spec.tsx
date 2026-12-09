/** @jest-environment jsdom */
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ChatLifecycleProvider } from '../../lifecycle';
import { useCopyLifecycle } from '../copy';

it('reports only confirmed message copies', () => {
  const onCopy = jest.fn();
  const copy = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const message = {
    messageId: 'reply',
    conversationId: 'thread',
    parentMessageId: 'prompt',
    text: 'Hello',
    isCreatedByUser: false,
  };
  const { result } = renderHook(() => useCopyLifecycle(message, copy), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <ChatLifecycleProvider value={{ onCopy }}>{children}</ChatLifecycleProvider>
    ),
  });
  const setCopied = jest.fn();
  expect(result.current(setCopied)).toBe(false);
  expect(onCopy).not.toHaveBeenCalled();
  expect(result.current(setCopied)).toBe(true);
  expect(onCopy.mock.calls).toEqual([[{ conversationId: 'thread', messageId: 'reply' }]]);
});
