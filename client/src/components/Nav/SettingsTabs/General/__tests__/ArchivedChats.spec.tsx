import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { ToastProvider } from '@librechat/client';
import userEvent from '@testing-library/user-event';
import { render, screen, within } from '@testing-library/react';
import { ArchivedChatsModal } from '../ArchivedChatsModal';

let mockConversations = [
  {
    conversationId: 'archived-1',
    title: '<think> Hmm, the user is asking for a very complicated conversation title',
    endpoint: 'agents',
    agent_id: 'agent-1',
    createdAt: '2025-08-01T00:00:00Z',
  },
];
let mockDeleteLoading = false;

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
  useAssistantsMapContext: () => ({}),
}));

jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: {} }),
  useConversationsInfiniteQuery: () => ({
    data: {
      pages: [
        {
          conversations: mockConversations,
        },
      ],
    },
    refetch: jest.fn(),
  }),
  useDeleteConversationMutation: () => ({ mutate: jest.fn(), isLoading: mockDeleteLoading }),
  useArchiveConvoMutation: () => ({ mutate: jest.fn() }),
}));

jest.mock('~/store', () => {
  const { atom } = jest.requireActual('recoil');
  return {
    __esModule: true,
    default: {
      search: atom({ key: 'archived-chats-test-search', default: { enabled: false } }),
    },
  };
});

function renderArchive() {
  return render(
    <RecoilRoot>
      <MemoryRouter>
        <ToastProvider>
          <ArchivedChatsModal open onOpenChange={jest.fn()} />
        </ToastProvider>
      </MemoryRouter>
    </RecoilRoot>,
  );
}

describe('archived chats presentation', () => {
  beforeEach(() => {
    mockDeleteLoading = false;
    mockConversations = [
      {
        conversationId: 'archived-1',
        title: '<think> Hmm, the user is asking for a very complicated conversation title',
        endpoint: 'agents',
        agent_id: 'agent-1',
        createdAt: '2025-08-01T00:00:00Z',
      },
    ];
  });

  it('uses the agent avatar from the conversation list', () => {
    renderArchive();
    expect(screen.queryByRole('img', { name: 'Archive agent' })).toHaveAttribute(
      'src',
      '/images/agent.png',
    );
  });

  it('reserves a nonshrinking icon slot beside long titles', () => {
    renderArchive();
    const link = screen.getByRole('link');
    expect(link.parentElement?.firstElementChild).toHaveClass('size-5', 'shrink-0');
  });

  it('lets the title shrink without compressing the icon', () => {
    renderArchive();
    expect(screen.getByRole('link')).toHaveClass('min-w-0');
  });

  it('provides a larger desktop dialog', () => {
    renderArchive();
    expect(screen.getByRole('dialog')).toHaveClass('max-w-5xl');
  });

  it('normalizes empty and whitespace titles to Untitled in rows and delete dialog, and keeps Delete label while pending', async () => {
    const user = userEvent.setup();
    mockConversations = [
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
    ];
    const { rerender } = renderArchive();

    const links = screen.getAllByRole('link', {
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

    mockDeleteLoading = true;
    rerender(
      <RecoilRoot>
        <MemoryRouter>
          <ToastProvider>
            <ArchivedChatsModal open onOpenChange={jest.fn()} />
          </ToastProvider>
        </MemoryRouter>
      </RecoilRoot>,
    );

    const pendingButton = within(confirmDialog).getByRole('button', { name: 'com_ui_delete' });
    expect(pendingButton).toBeDisabled();
    expect(pendingButton).toHaveAttribute('aria-busy', 'true');
    expect(within(pendingButton).getByText('com_ui_delete')).toHaveClass('opacity-0');
    expect(pendingButton.querySelector('svg[aria-hidden="true"]')).toBeInTheDocument();
  });
});
