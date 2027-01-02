import { RecoilRoot, useRecoilValue } from 'recoil';
import { act, render, screen } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import { TitleWriter } from '../UnifiedSidebar';
import store from '~/store';

const mockUseTitleGeneration = jest.fn();
const mockSignedInTransport = { reconnectToStream: jest.fn() };

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ isAuthenticated: true }),
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/data-provider', () => ({
  useTitleGeneration: (...args: unknown[]) => mockUseTitleGeneration(...args),
}));

jest.mock('~/Providers/ChatTransportContext', () => ({
  useSignedInTransport: () => mockSignedInTransport,
}));

function OpenTitle() {
  const open = useRecoilValue(store.conversationByIndex(0));
  return <span data-testid="open-title">{open?.title ?? ''}</span>;
}

describe('TitleWriter', () => {
  beforeEach(() => {
    mockUseTitleGeneration.mockClear();
  });

  it('subscribes to title updates with the signed-in transport and updates the open chat heading', () => {
    const convo = { conversationId: 'chat-1', title: 'New Chat' } as TConversation;
    render(
      <RecoilRoot
        initializeState={({ set }) => {
          set(store.conversationByIndex(0), convo);
        }}
      >
        <TitleWriter />
        <OpenTitle />
      </RecoilRoot>,
    );

    expect(mockUseTitleGeneration).toHaveBeenCalledWith(
      true,
      mockSignedInTransport,
      expect.any(Function),
    );
    const onTitle = mockUseTitleGeneration.mock.calls.at(-1)?.[2] as (
      id: string,
      state: { title: string },
    ) => void;
    act(() => onTitle('chat-1', { title: 'Retried Workspace Title' }));
    expect(screen.getByTestId('open-title')).toHaveTextContent('Retried Workspace Title');
  });
});
