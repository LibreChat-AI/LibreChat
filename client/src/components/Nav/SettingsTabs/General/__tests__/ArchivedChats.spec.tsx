import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ArchivedChatsModal } from '../ArchivedChatsModal';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getAIEndpoints: jest.fn(),
      listConversations: jest.fn(),
      deleteConversation: jest.fn(),
      archiveConversation: jest.fn(),
    },
  };
});

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

jest.mock('react-i18next', () => {
  const actualReact = jest.requireActual('react') as typeof import('react');
  return {
    useTranslation: () => ({
      t: (key: string) => key,
      i18n: { language: 'en' },
    }),
    Trans: ({
      i18nKey,
      values,
      components,
    }: {
      i18nKey: string;
      values?: { title?: string };
      components?: { strong?: React.ReactElement };
    }) => {
      const strong = components?.strong
        ? actualReact.cloneElement(components.strong, {}, values?.title ?? '')
        : null;
      return actualReact.createElement('span', null, i18nKey, ' ', strong);
    },
  };
});

jest.mock('~/Providers', () => ({
  useAgentsMapContext: () => ({
    'agent-1': { name: 'Archive agent', avatar: { filepath: '/images/agent.png' } },
  }),
}));

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      search: atom({ key: 'archived-chats-test-search', default: { enabled: false } }),
      queriesEnabled: atom({ key: 'archived-chats-test-queries-enabled', default: true }),
    },
  };
});

function renderArchive() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <RecoilRoot>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ToastProvider>
            <ArchivedChatsModal open onOpenChange={jest.fn()} />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </RecoilRoot>,
  );
}

describe('archived chats presentation', () => {
  const getAIEndpoints = dataService.getAIEndpoints as jest.Mock;
  const listConversations = dataService.listConversations as jest.Mock;
  const deleteConversation = dataService.deleteConversation as jest.Mock;

  beforeEach(() => {
    getAIEndpoints.mockReset().mockResolvedValue({});
    deleteConversation.mockReset();
    listConversations.mockReset().mockResolvedValue({
      conversations: [
        {
          conversationId: 'archived-1',
          title: '<think> Hmm, the user is asking for a very complicated conversation title',
          endpoint: 'agents',
          agent_id: 'agent-1',
          createdAt: '2025-08-01T00:00:00Z',
        },
      ],
      nextCursor: null,
    });
  });

  it('uses the agent avatar from the conversation list', async () => {
    renderArchive();
    expect(await screen.findByRole('img', { name: 'Archive agent' })).toHaveAttribute(
      'src',
      '/images/agent.png',
    );
  });

  it('reserves a nonshrinking icon slot beside long titles', async () => {
    renderArchive();
    const link = await screen.findByRole('link');
    expect(link.parentElement?.firstElementChild).toHaveClass('size-5', 'shrink-0');
  });

  it('lets the title shrink without compressing the icon', async () => {
    renderArchive();
    expect(await screen.findByRole('link')).toHaveClass('min-w-0');
  });

  it('provides a larger desktop dialog', () => {
    renderArchive();
    expect(screen.getByRole('dialog')).toHaveClass('max-w-5xl');
  });

  it('normalizes empty and whitespace titles to Untitled and transitions through real pending delete state', async () => {
    const user = userEvent.setup();
    let resolveDelete!: (value: { acknowledged: boolean; deletedCount: number }) => void;
    deleteConversation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );
    listConversations.mockResolvedValue({
      conversations: [
        {
          conversationId: 'archived-empty',
          title: '',
          endpoint: 'agents',
          agent_id: 'agent-1',
          createdAt: '2025-08-01T00:00:00Z',
        },
        {
          conversationId: 'archived-spaces',
          title: '   ',
          endpoint: 'agents',
          agent_id: 'agent-1',
          createdAt: '2025-08-02T00:00:00Z',
        },
      ],
      nextCursor: null,
    });

    renderArchive();

    const links = await screen.findAllByRole('link', {
      name: 'com_ui_open_archived_chat_new_tab_title:{"title":"com_ui_untitled"}',
    });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveTextContent('com_ui_untitled');
      expect(link.querySelector('span[dir="auto"]')).toHaveClass('truncate');
    }

    const deleteButtons = screen.getAllByRole('button', {
      name: 'com_ui_delete_conversation_tooltip',
    });
    await user.click(deleteButtons[0]);

    const dialogs = screen.getAllByRole('dialog');
    const confirmDialog = dialogs[dialogs.length - 1];
    const strong = confirmDialog.querySelector('strong');
    expect(strong).toHaveTextContent('com_ui_untitled');
    expect(strong).toHaveClass('wrap-anywhere');

    const confirmButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
    await user.click(confirmButton);

    await waitFor(() => {
      const pendingButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
      expect(pendingButton).toBeDisabled();
      expect(pendingButton).toHaveAttribute('aria-busy', 'true');
      expect(within(pendingButton).getByText('com_ui_delete')).toHaveClass('opacity-0');
      expect(pendingButton.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
    });
    expect(deleteConversation).toHaveBeenCalledWith({ conversationId: 'archived-empty' });

    resolveDelete({ acknowledged: true, deletedCount: 1 });

    await waitFor(() => {
      expect(confirmDialog).not.toBeInTheDocument();
    });
  });

  it('asks to move the files of the chat too when that is ticked', async () => {
    const user = userEvent.setup();
    deleteConversation.mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    renderArchive();

    await user.click(
      await screen.findByRole('button', { name: 'com_ui_delete_conversation_tooltip' }),
    );
    const box = screen.getByRole('checkbox', { name: 'com_ui_delete_chat_files' });
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByRole('button', { name: 'com_ui_delete' }));

    await waitFor(() =>
      expect(deleteConversation).toHaveBeenCalledWith({
        conversationId: 'archived-1',
        trashFiles: true,
      }),
    );
  });
});
