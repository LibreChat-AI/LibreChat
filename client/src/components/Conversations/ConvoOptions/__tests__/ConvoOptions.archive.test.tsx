import React from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@testing-library/jest-dom';
import ConvoOptions from '../ConvoOptions';

const mockArchive = jest.fn();
const mockRestore = jest.fn();
const mockNavigate = jest.fn();
const mockNewConversation = jest.fn();
const mockRetainView = jest.fn();
const mockSetIsPopoverActive = jest.fn();
const mockMutationHook = jest.fn();
const mockDeleteOptions: { current?: { onSuccess?: () => void } } = {};

jest.mock('@ariakit/react', () => ({
  MenuButton: jest
    .requireActual('react')
    .forwardRef(
      (
        { children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>,
        ref: React.ForwardedRef<HTMLButtonElement>,
      ) => (
        <button ref={ref} {...props}>
          {children}
        </button>
      ),
    ),
}));
jest.mock('~/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' '),
  rowActionClasses: () => 'row-action',
}));
jest.mock('librechat-data-provider', () => ({
  QueryKeys: { messages: 'messages' },
  PermissionTypes: { SHARED_LINKS: 'shared_links' },
  Permissions: { CREATE: 'create' },
}));
jest.mock('@librechat/client', () => ({
  DropdownPopup: ({
    trigger,
    items,
  }: {
    trigger: React.ReactNode;
    items: Array<{ label: string; onClick: () => void }>;
  }) => (
    <>
      {trigger}
      {items
        .filter((item) => item.label === 'com_ui_archive' || item.label === 'com_ui_unarchive')
        .map((item) => (
          <button key={item.label} type="button" onClick={item.onClick}>
            {item.label}
          </button>
        ))}
    </>
  ),
  Spinner: () => <span role="status" />,
  buttonVariants: () => '',
  useToastContext: () => ({ showToast: jest.fn() }),
  useMediaQuery: () => false,
  useRemScale: () => 1,
}));

jest.mock('~/data-provider', () => ({
  useDuplicateConversationMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useAssignConversationToProjectMutation: () => ({ mutate: jest.fn(), isLoading: false }),
  useDeleteConversationMutation: (options: { onSuccess?: () => void }) => {
    mockMutationHook('delete');
    mockDeleteOptions.current = options;
    return { mutate: jest.fn(), isLoading: false };
  },
  useGetStartupConfig: () => ({ data: { sharedLinksEnabled: false } }),
  usePinConversationMutation: () => {
    mockMutationHook('pin');
    return { mutate: jest.fn(), isLoading: false };
  },
  useMarkConversationUnreadMutation: () => {
    mockMutationHook('markUnread');
    return { mutate: jest.fn(), isLoading: false };
  },
}));

jest.mock('~/hooks', () => ({
  useHasAccess: () => true,
  useLocalize: () => (key: string) => key,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
  useNewConvo: () => ({ newConversation: mockNewConversation }),
  useProjectsAccess: () => ({ canUse: false }),
}));

jest.mock('~/hooks/Messages/useCopyToClipboard', () => () => jest.fn());
jest.mock('~/hooks/Chat/useProjectMenuItem', () => () => ({}));

jest.mock('~/hooks/Conversations/useArchive', () => ({
  __esModule: true,
  default: () => {
    mockMutationHook('archive');
    return { archive: mockArchive, restore: mockRestore, isLoading: false };
  },
}));

/** The chat on screen when a request settles; `useOpenConversationId.spec` covers how it is read. */
let mockOpenConvoId: string | undefined = 'conversation-1';

jest.mock('~/hooks/Conversations/useOpenConversationId', () => ({
  __esModule: true,
  default: () => () => mockOpenConvoId,
}));

jest.mock('react-router-dom', () => {
  const actual = jest.requireActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

jest.mock('../DeleteButton', () => () => null);
jest.mock('../ShareButton', () => () => null);

const renderOptions = (isArchived: boolean, isActiveConvo = false) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (active: boolean) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/c/conversation-1']}>
        <Routes>
          <Route
            path="/c/:conversationId"
            element={
              <ConvoOptions
                conversationId="conversation-1"
                title="A conversation"
                isArchived={isArchived}
                retainView={mockRetainView}
                renameHandler={jest.fn()}
                isPopoverActive={true}
                setIsPopoverActive={mockSetIsPopoverActive}
                isActiveConvo={active}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );

  const { rerender } = render(tree(isActiveConvo));
  /** Opening another chat moves the route and drops this row's active state. */
  return { openAnotherChat: () => rerender(tree(false)) };
};

describe('ConvoOptions archive action', () => {
  beforeEach(() => {
    mockArchive.mockReset();
    mockRestore.mockReset();
  });

  /** The row's own state decides the direction: an unarchived pin stays listed beside the
   *  archive, and the previous page's rows outlive a status switch, so a list-level flag
   *  would offer to restore a conversation that was never archived. */
  it.each([
    ['archives', false, 'com_ui_archive'],
    ['restores', true, 'com_ui_unarchive'],
  ])('%s the conversation of its row', (_name, isArchived, label) => {
    renderOptions(isArchived);
    fireEvent.click(screen.getByRole('button', { name: label }));

    const [asked, other] = isArchived ? [mockRestore, mockArchive] : [mockArchive, mockRestore];
    expect(asked).toHaveBeenCalledWith('conversation-1');
    expect(other).not.toHaveBeenCalled();
  });
});

describe('ConvoOptions delete action', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
    mockNewConversation.mockReset();
    mockRetainView.mockReset();
    mockOpenConvoId = 'conversation-1';
    mockDeleteOptions.current = undefined;
  });

  it('opens a new chat when the conversation it deleted is the one on screen', () => {
    renderOptions(false, true);

    act(() => mockDeleteOptions.current?.onSuccess?.());

    expect(mockNewConversation).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true });
    expect(mockRetainView).toHaveBeenCalled();
  });

  it('leaves an unsent chat alone when another conversation is deleted', () => {
    mockOpenConvoId = 'new';
    renderOptions(false);

    act(() => mockDeleteOptions.current?.onSuccess?.());

    expect(mockNewConversation).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockRetainView).toHaveBeenCalled();
  });
});

describe('ConvoOptions mount cost', () => {
  const ROWS = 30;
  const renderRows = (openIndex: number | null) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (open: number | null) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/c/conversation-0']}>
          <Routes>
            <Route
              path="/c/:conversationId"
              element={
                <>
                  {Array.from({ length: ROWS }, (_, index) => (
                    <ConvoOptions
                      key={index}
                      conversationId={`conversation-${index}`}
                      title={`Chat ${index}`}
                      retainView={mockRetainView}
                      renameHandler={jest.fn()}
                      isPopoverActive={index === open}
                      setIsPopoverActive={mockSetIsPopoverActive}
                      isActiveConvo={false}
                    />
                  ))}
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(tree(openIndex));
    return { open: (index: number | null) => view.rerender(tree(index)) };
  };

  beforeEach(() => {
    mockMutationHook.mockReset();
  });

  /** A Pinned section mounts every row at once, and every row the pointer crossed keeps its
   *  trigger: those triggers must not each carry the menu's mutations and route subscriptions. */
  it('runs no menu mutations for triggers whose menu was never used', () => {
    renderRows(null);

    expect(screen.getAllByRole('button', { name: 'com_nav_convo_menu_options' })).toHaveLength(
      ROWS,
    );
    expect(mockMutationHook).not.toHaveBeenCalled();
  });

  it('mounts the menu actions for the one row whose menu opens, and keeps them after it closes', () => {
    const rows = renderRows(null);

    act(() => rows.open(4));
    const hooksWhileOpen = new Set(mockMutationHook.mock.calls.map(([name]) => name));
    expect(hooksWhileOpen).toEqual(new Set(['delete', 'archive', 'pin', 'markUnread']));

    mockMutationHook.mockReset();
    act(() => rows.open(null));
    /* Only the row that was opened renders again, and it keeps its actions mounted. */
    expect(mockMutationHook).toHaveBeenCalledTimes(4);
  });
});
