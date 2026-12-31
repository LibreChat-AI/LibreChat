import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import type { TConversation } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';

let mockIsUnseen = false;
let mockInterface: { conversationIcons?: boolean } | undefined;

jest.mock('@librechat/client', () => ({
  useMediaQuery: () => false,
  useRemScale: () => 1,
  useToastContext: () => ({ showToast: jest.fn() }),
  Spinner: ({ className, size }: { className?: string; size?: string | number }) => (
    <svg data-testid="status-ring" className={className} data-size={size} />
  ),
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  TooltipAnchor: ({ render: trigger }: { render?: React.ReactElement }) => trigger ?? null,
}));

jest.mock('~/hooks', () => ({
  useProjectsAccess: () => ({ loaded: true, canUse: true, canCreate: true }),
  useLocalize: () => (key: string) => key,
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
  useShiftKey: () => false,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { sharedLinksEnabled: false, interface: mockInterface } }),
  useUpdateConversationMutation: () => ({ mutateAsync: jest.fn() }),
  usePinConversationMutation: () => ({ mutate: jest.fn() }),
  useProjectName: () => 'Scheduling',
}));

jest.mock('react-router-dom', () => ({
  useParams: () => ({ conversationId: 'other-convo' }),
}));

jest.mock('recoil', () => ({
  useRecoilValue: () => [],
}));

jest.mock('~/store', () => ({
  __esModule: true,
  default: {
    conversationIdByIndex: () => 'conversationIdByIndex',
  },
}));

jest.mock('~/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  logger: { error: jest.fn() },
  setDocumentTitle: jest.fn(),
  isConversationUnseen: () => mockIsUnseen,
  hasRealTitle: (title: string) => !!title && title !== 'New Chat',
}));

jest.mock('../ConvoOptions', () => ({
  ConvoOptions: () => <div data-testid="convo-options" />,
}));

jest.mock('../ConversationEndpointIcon', () => ({
  __esModule: true,
  default: () => <div data-testid="convo-icon" />,
}));

jest.mock('../RenameForm', () => ({
  __esModule: true,
  default: () => <form data-testid="rename-form" />,
}));

import Conversation from '../Convo';

const conversation = {
  conversationId: 'convo-1',
  title: 'Tool Approval UI',
} as TConversation;

const renderRow = (
  props: {
    isGenerating?: boolean;
    isWaiting?: boolean;
    isWorking?: boolean;
    convo?: TConversation;
    workspace?: boolean;
    date?: { raw: string; label: string };
  } = {},
) =>
  render(
    <WorkspaceContext.Provider value={props.workspace === true}>
      <DndProvider backend={HTML5Backend}>
        <Conversation
          conversation={props.convo ?? conversation}
          retainView={jest.fn()}
          toggleNav={jest.fn()}
          isGenerating={props.isGenerating}
          isWaiting={props.isWaiting}
          isWorking={props.isWorking}
          date={props.date}
          showProjectBadge
        />
      </DndProvider>
    </WorkspaceContext.Provider>,
  );

const rowLink = () => screen.getByRole('link', { name: /^com_ui_conversation_label/ });
const unreadDot = (container: HTMLElement) =>
  container.querySelector('span[aria-hidden="true"].bg-status-info');
const waitingDot = (container: HTMLElement) =>
  container.querySelector('span[aria-hidden="true"].bg-status-warning');

describe('Conversation row status', () => {
  beforeEach(() => {
    mockIsUnseen = false;
    mockInterface = undefined;
  });

  it('shows the endpoint icon by default and when conversationIcons is true', () => {
    renderRow();
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
    cleanup();
    mockInterface = { conversationIcons: true };
    renderRow();
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
  });

  it('renders no icon or leading box when conversationIcons is false', () => {
    mockInterface = { conversationIcons: false };
    const { container } = renderRow();

    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
    expect(container.querySelector('.size-5')).toBeNull();
    expect(screen.getByText('Tool Approval UI')).toBeInTheDocument();
  });

  it('keeps the running ring and the unread dot when the icon is hidden', () => {
    mockInterface = { conversationIcons: false };
    renderRow({ isGenerating: true });
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
    expect(screen.getByTestId('status-ring')).toBeInTheDocument();
    cleanup();

    mockIsUnseen = true;
    const { container } = renderRow();
    expect(unreadDot(container)).not.toBeNull();
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
  });

  it('rings the avatar while running and keeps the row menu reachable', () => {
    renderRow({ isGenerating: true });

    const ring = screen.getByTestId('status-ring');
    expect(rowLink()).toContainElement(ring);
    expect(rowLink()).toHaveAccessibleName('com_ui_conversation_label, com_ui_generating');
    /* The trailing slot used to hold the spinner in place of the menu, so a running chat
       could not be renamed or archived from the list. */
    fireEvent.contextMenu(screen.getByTestId('convo-item'));
    expect(screen.getByTestId('convo-options')).toBeInTheDocument();
    expect(screen.getAllByTestId('status-ring')).toHaveLength(1);
    expect(rowLink()).toContainElement(ring);
  });

  it('sizes and offsets the ring in rem so it stays centered on the avatar at any UI scale', () => {
    renderRow({ isGenerating: true });

    const className = screen.getByTestId('status-ring').getAttribute('class') ?? '';
    expect(className).toContain('size-[2.125rem]');
    expect(className).toContain('-top-[0.4375rem]');
    expect(className).toContain('-inset-s-[0.4375rem]');
    expect(className).not.toMatch(/\[\d+px\]/);
  });

  it('marks an unseen reply on the avatar and in the title weight', () => {
    mockIsUnseen = true;
    const { container } = renderRow();

    const dot = unreadDot(container);
    expect(dot).not.toBeNull();
    expect(rowLink()).toContainElement(dot as HTMLElement);
    expect(rowLink()).toHaveAccessibleName('com_ui_conversation_label, com_ui_unread');
    expect(screen.getByText('Tool Approval UI').parentElement).toHaveClass('font-semibold');
  });

  it('keeps the answer unread while a helper is still working', () => {
    mockIsUnseen = true;
    renderRow({ isWorking: true });
    expect(screen.getByTestId('status-ring')).toBeInTheDocument();
    expect(rowLink()).toHaveAccessibleName(
      'com_ui_conversation_label, com_ui_running_chats, com_ui_unread',
    );
  });

  it('shows only the ring when a chat with an unseen reply runs again', () => {
    mockIsUnseen = true;
    const { container } = renderRow({ isGenerating: true });

    expect(screen.getByTestId('status-ring')).toBeInTheDocument();
    expect(unreadDot(container)).toBeNull();
    expect(rowLink()).toHaveAccessibleName('com_ui_conversation_label, com_ui_generating');
    expect(screen.getByText('Tool Approval UI').parentElement).not.toHaveClass('font-semibold');
  });

  it('announces Needs you without a spinner or unread dot when waiting for an answer', () => {
    mockIsUnseen = true;
    const { container } = renderRow({ isGenerating: true, isWaiting: true });

    expect(waitingDot(container)).not.toBeNull();
    expect(screen.queryByTestId('status-ring')).not.toBeInTheDocument();
    expect(unreadDot(container)).toBeNull();
    expect(rowLink()).toHaveAccessibleName('com_ui_conversation_label, com_ui_work_needs_you');
  });

  it('shows the waiting indicator in the gutter when conversation icons are hidden', () => {
    mockInterface = { conversationIcons: false };
    const { container } = renderRow({ isGenerating: true, isWaiting: true });

    expect(waitingDot(container)).not.toBeNull();
    expect(screen.queryByTestId('status-ring')).not.toBeInTheDocument();
    expect(rowLink()).toHaveAccessibleName('com_ui_conversation_label, com_ui_work_needs_you');
  });

  it('draws no status on an idle, read chat', () => {
    const { container } = renderRow();

    expect(screen.queryByTestId('status-ring')).not.toBeInTheDocument();
    expect(unreadDot(container)).toBeNull();
    expect(rowLink()).toHaveAccessibleName('com_ui_conversation_label');
  });

  it('names the project of a filed chat listed under Chats', () => {
    renderRow({ convo: { ...conversation, chatProjectId: 'project-1' } as TConversation });

    expect(screen.getByTestId('convo-project-badge')).toHaveAttribute('title', 'com_ui_in_project');
    expect(rowLink()).toHaveAccessibleDescription('com_ui_in_project');
  });

  it('shows per-conversation icons in workspace mode and respects conversationIcons: false', () => {
    renderRow({ workspace: true });
    expect(screen.getByTestId('convo-icon')).toBeInTheDocument();
    cleanup();

    mockInterface = { conversationIcons: false };
    renderRow({ workspace: true });
    expect(screen.queryByTestId('convo-icon')).not.toBeInTheDocument();
  });

  it('keeps unread and generating rows aligned with read rows when icons are hidden', () => {
    mockInterface = { conversationIcons: false };
    const { container: readContainer } = renderRow();
    const readButtonClass = readContainer.querySelector('[data-conversation-link]')?.className;
    expect(readContainer.querySelector('.size-5')).toBeNull();
    cleanup();

    mockIsUnseen = true;
    const { container: unreadContainer } = renderRow();
    const unreadButtonClass = unreadContainer.querySelector('[data-conversation-link]')?.className;
    expect(unreadDot(unreadContainer)).not.toBeNull();
    expect(unreadContainer.querySelector('.size-5')).toBeNull();
    expect(unreadButtonClass).toBe(readButtonClass);
  });

  it('keeps workspace date non-interactive and swaps date and actions instantly on hover', () => {
    const { container } = renderRow({
      workspace: true,
      date: { raw: '2026-12-20T12:00:00.000Z', label: '2m ago' },
    });

    const time = container.querySelector('time');
    expect(time).not.toBeNull();
    expect(time?.className).toContain('pointer-events-none');
    expect(time?.className).toContain('transition-none');
    expect(time?.className).not.toContain('duration-150');

    fireEvent.mouseEnter(screen.getByTestId('convo-item'));
    expect(screen.getByTestId('convo-options')).toBeInTheDocument();
    const actionSlot = screen.getByTestId('convo-options').parentElement;
    expect(actionSlot?.className).toContain('transition-none');
    expect(actionSlot?.className).not.toContain('duration-150');
  });
});
