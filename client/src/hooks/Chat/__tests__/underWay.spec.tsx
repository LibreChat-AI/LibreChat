import { QueryKeys } from 'librechat-data-provider';
import { renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import useWithoutUnderWay from '../underWay';

const CHAT = 'chat-1';
const row = (messageId: string, extra: Partial<TMessage> = {}): TMessage => ({
  messageId,
  conversationId: CHAT,
  parentMessageId: null,
  isCreatedByUser: false,
  text: messageId,
  ...extra,
});
const question = row('question', { isCreatedByUser: true });

function shown(messages: TMessage[], answering?: Record<string, string[]>) {
  const client = new QueryClient();
  client.setQueryData([QueryKeys.activeJobs], { activeJobIds: [], answering });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useWithoutUnderWay(messages, CHAT), { wrapper }).result.current;
}

it('leaves out what a run that is not over stored of its answer', () => {
  const messages = [question, row('resp_1', { unfinished: true })];
  expect(shown(messages, { [CHAT]: ['resp_1'] })).toEqual([question]);
});

it.each([
  ['the run is over', [question, row('resp_1', { unfinished: true })], undefined],
  ['the answer is complete', [question, row('resp_1')], { [CHAT]: ['resp_1'] }],
  [
    'another answer broke off',
    [question, row('old', { unfinished: true })],
    { [CHAT]: ['resp_1'] },
  ],
])('hands on the same list when %s', (_when, messages, answering) => {
  expect(shown(messages, answering)).toBe(messages);
});
