import React from 'react';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('waits for a fresh parent record when the detail cache is already populated', async () => {
    client.setQueryData([QueryKeys.conversation, id], {
      ...parent,
      codeApprovalMode: 'fullAccess',
    });
    fetch.mockResolvedValue(parent);
    renderLink(id);

    expect(screen.queryByRole('button', { name: 'Back to parent chat' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Back to parent chat' }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockNavigateToConvo).toHaveBeenCalledWith(parent);
  });

  it('does not expose cached parent settings when the fresh read fails', async () => {
    client.setQueryData([QueryKeys.conversation, id], parent);
    fetch.mockRejectedValue(new Error('Unavailable'));
    renderLink(id);

    await waitFor(() =>
      expect(client.getQueryState([QueryKeys.conversation, id])?.status).toBe('error'),
    );
    expect(screen.queryByRole('button', { name: 'Back to parent chat' })).not.toBeInTheDocument();
    expect(mockNavigateToConvo).not.toHaveBeenCalled();
  });

  it('does not load an empty parent thread ID', () => {
    const { container } = renderLink('   ');
    expect(container).toBeEmptyDOMElement();
    expect(fetch).not.toHaveBeenCalled();
  });
});
