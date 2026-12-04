import React from 'react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SubagentThreadLink from '../SubagentThreadLink';

const mockNavigateToConvo = jest.fn();

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getConversationById: jest.fn() },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => () => 'Back to parent chat',
  useNavigateToConvo: () => ({ navigateToConvo: mockNavigateToConvo }),
}));

jest.mock('lucide-react', () => ({
  ChevronLeft: () => <span data-testid="left-icon" />,
}));

describe('SubagentThreadLink', () => {
  const id = 'parent-thread';
  const parent = {
    conversationId: id,
    endpoint: null,
    title: 'Parent',
    createdAt: '',
    updatedAt: '',
    codeApprovalMode: 'acceptEdits' as const,
  };
  const fetch = jest.mocked(dataService.getConversationById);
  let client: QueryClient;
  const renderLink = (threadId: string) =>
    render(
      <QueryClientProvider client={client}>
        <SubagentThreadLink threadId={threadId} />
      </QueryClientProvider>,
    );

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fetch.mockReset();
    mockNavigateToConvo.mockReset();
  });

  afterEach(() => client.clear());

  it('fetches saved parent settings instead of opening an older sidebar row', async () => {
    client.setQueryData([QueryKeys.allConversations], {
      pages: [{ conversations: [{ ...parent, codeApprovalMode: 'fullAccess', messages: [] }] }],
      pageParams: [undefined],
    });
    fetch.mockResolvedValue(parent);
    renderLink(id);

    fireEvent.click(await screen.findByRole('button', { name: 'Back to parent chat' }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(id);
    expect(mockNavigateToConvo).toHaveBeenCalledWith(parent);
    expect(screen.getByTestId('left-icon')).toBeInTheDocument();
  });

  it('reuses an existing parent detail without refetching on mount', () => {
    client.setQueryData([QueryKeys.conversation, id], parent);
    renderLink(id);

    fireEvent.click(screen.getByRole('button', { name: 'Back to parent chat' }));
    expect(mockNavigateToConvo).toHaveBeenCalledWith(parent);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not load an empty parent thread ID', () => {
    const { container } = renderLink('   ');
    expect(container).toBeEmptyDOMElement();
    expect(fetch).not.toHaveBeenCalled();
  });
});
