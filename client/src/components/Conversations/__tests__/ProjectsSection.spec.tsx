import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

type Page = { conversations: { conversationId: string; title: string }[]; nextCursor: null };

const mockListChats = jest.fn<Promise<Page>, [string]>();

const mockProjects = [
  { _id: 'p1', name: 'Home' },
  { _id: 'p2', name: 'Guardrails' },
];
const mockListed = { current: mockProjects };
const mockShared: { current: { _id: string; name: string; owner: string }[] } = { current: [] };

jest.mock('~/data-provider', () => {
  const { useInfiniteQuery } = jest.requireActual('@tanstack/react-query');
  return {
    useGetStartupConfig: jest.requireActual('~/data-provider/Endpoints/queries')
      .useGetStartupConfig,
    useUpdateProjectMutation: jest.requireActual('~/data-provider/Projects/mutations')
      .useUpdateProjectMutation,
    useActiveJobs: () => ({ data: undefined }),
    useProjectsInfiniteQuery: () => ({
      data: {
        pages: [{ projects: mockListed.current, shared: mockShared.current, nextCursor: null }],
      },
      isLoading: false,
    }),
    /** The real observer, so the spec sees what a disabled query actually reports. */
    useConversationsInfiniteQuery: (params: { projectId: string }, config: object) =>
      useInfiniteQuery({
        queryKey: ['project-chats', params.projectId],
        queryFn: () => mockListChats(params.projectId),
        ...config,
      }),
  };
});

jest.mock('react-dnd', () => ({
  useDrop: () => [{ isDropOver: false, canDrop: false }, () => undefined],
}));

jest.mock('../dnd', () => ({
  CONVERSATION_DRAG_TYPE: 'conversation',
  markExternalHover: () => undefined,
  useAssignDroppedConversation: () => () => Promise.resolve(true),
  useEffectiveProjectId: () => () => null,
}));

const mockProjectsAccess = { current: { loaded: true, canUse: true, canCreate: true } };
jest.mock('~/hooks', () => ({
  useProjectsAccess: () => mockProjectsAccess.current,
  useLocalize: () => (key: string) => key,
  useLocalStorage: () => [true, () => undefined],
  useNewConvo: () => ({ newConversation: () => undefined }),
}));

jest.mock('~/utils', () => ({
  normalizeStartupConfigModelSpecs:
    jest.requireActual('~/utils/endpoints').normalizeStartupConfigModelSpecs,
  clearMessagesCache: () => undefined,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  rowActionClasses: () => '',
}));

jest.mock('~/components/ui', () => ({
  Collapse: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TooltipAnchor: ({ render: anchor }: { render: React.ReactNode }) => <>{anchor}</>,
}));

jest.mock('~/components/Projects/ProjectCreateDialog', () => () => null);
jest.mock('~/components/Projects/ProjectDeleteDialog', () => () => null);

jest.mock('../Convo', () => ({
  __esModule: true,
  default: ({ conversation }: { conversation: { title: string } }) => (
    <div>{conversation.title}</div>
  ),
}));

import ProjectsSection from '../ProjectsSection';

const renderSection = (editor?: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RecoilRoot>
        <MemoryRouter>
          <ProjectsSection toggleNav={(afterSlide) => afterSlide?.()} isAuthenticated />
          {editor}
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );

describe('ProjectsSection closed projects', () => {
  let resolveChats: (page: Page) => void;

  beforeEach(() => {
    mockListChats.mockImplementation(
      () =>
        new Promise<Page>((resolve) => {
          resolveChats = resolve;
        }),
    );
  });

  it('mounts neither skeletons nor an empty notice for a project that was never opened', () => {
    renderSection();

    expect(screen.queryByTestId('project-chats-loading-p1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('project-chats-loading-p2')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_project_chats')).not.toBeInTheDocument();
    expect(mockListChats).not.toHaveBeenCalled();
  });

  it('shows skeletons the moment a project opens, then its chats', async () => {
    renderSection();

    fireEvent.click(screen.getByRole('button', { name: 'Home' }));

    expect(screen.getByTestId('project-chats-loading-p1')).toBeInTheDocument();
    expect(screen.queryByTestId('project-chats-loading-p2')).not.toBeInTheDocument();
    expect(mockListChats).toHaveBeenCalledWith('p1');

    await act(async () => {
      resolveChats({ conversations: [{ conversationId: 'c1', title: 'First' }], nextCursor: null });
    });

    expect(await screen.findByTestId('project-chats-p1')).toHaveTextContent('First');
    expect(screen.queryByTestId('project-chats-loading-p1')).not.toBeInTheDocument();
  });

  it('calls a project empty only once its chats came back empty', async () => {
    renderSection();

    fireEvent.click(screen.getByRole('button', { name: 'Home' }));
    expect(screen.queryByText('com_ui_no_project_chats')).not.toBeInTheDocument();

    await act(async () => {
      resolveChats({ conversations: [], nextCursor: null });
    });

    expect(await screen.findByText('com_ui_no_project_chats')).toBeInTheDocument();
  });
});

describe('ProjectsSection row menus', () => {
  /** Ariakit's menu trigger is a hovercard anchor: it adds this to the document as it mounts. */
  const anchors = (listen: jest.SpyInstance) =>
    listen.mock.calls.filter(([type]) => type === 'mouseleave').length;
  const triggers = () => screen.getAllByRole('button', { name: 'com_ui_more_options' });
  const menus = () => screen.queryAllByRole('menu');
  /** jsdom has no PointerEvent: React derives enter from `pointerover`, typed here by hand. */
  const enter = (target: Element, pointerType: string) => {
    const event = new MouseEvent('pointerover', { bubbles: true, relatedTarget: null });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    act(() => {
      target.dispatchEvent(event);
    });
  };

  let listen: jest.SpyInstance;
  beforeEach(() => {
    listen = jest.spyOn(document, 'addEventListener');
  });
  afterEach(() => {
    listen.mockRestore();
  });

  it('adds nothing to the document for rows nobody has reached', () => {
    renderSection();

    expect(triggers()).toHaveLength(2);
    expect(anchors(listen)).toBe(0);
  });

  it('mounts the real trigger for a row the mouse enters, and keeps it', () => {
    renderSection();
    const row = screen.getByRole('button', { name: 'Home' }).parentElement!;

    enter(row, 'mouse');
    expect(anchors(listen)).toBe(1);
    enter(document.body, 'mouse');
    enter(row, 'mouse');

    expect(anchors(listen)).toBe(1);
    expect(menus()).toHaveLength(0);
  });

  it('mounts the real trigger once focus reaches the row, before Tab gets to it', () => {
    renderSection();

    act(() => screen.getByRole('button', { name: 'Home' }).focus());

    expect(anchors(listen)).toBe(1);
  });

  it('keeps the placeholder through a touch, and hands its click to the real trigger', () => {
    renderSection();
    const [placeholder] = triggers();

    enter(placeholder, 'touch');
    act(() => placeholder.focus());
    expect(anchors(listen)).toBe(0);
    expect(triggers()[0]).toBe(placeholder);

    fireEvent.click(placeholder);

    // The mounted trigger and the open popup each attach their own listener.
    expect(anchors(listen)).toBe(2);
    expect(menus()).toHaveLength(1);
    expect(triggers()[0]).not.toBe(placeholder);
    /** Ariakit took the click itself, so it knows its trigger and opened from it. */
    expect(triggers()[0]).toHaveAttribute('aria-expanded', 'true');
  });

  it.each(['ArrowDown', 'ArrowUp'])(
    'opens the menu from %s when focus came back onto the placeholder',
    (key) => {
      renderSection();
      /** Shift+Tab from the row below reaches the options button before anything else in the row. */
      const placeholder = triggers()[1];
      act(() => placeholder.focus());
      expect(anchors(listen)).toBe(0);

      fireEvent.keyDown(placeholder, { key });

      const trigger = triggers()[1];
      expect(trigger).not.toBe(placeholder);
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      expect(menus()).toHaveLength(1);
    },
  );

  it('leaves other keys to the placeholder', () => {
    renderSection();
    const placeholder = triggers()[1];
    act(() => placeholder.focus());

    fireEvent.keyDown(placeholder, { key: 'Tab', shiftKey: true });

    expect(triggers()[1]).toBe(placeholder);
    expect(anchors(listen)).toBe(0);
  });
});

describe('sidebar project editing', () => {
  beforeEach(() => {
    jest.spyOn(request, 'get').mockResolvedValue({ appTitle: 'LibreChat' });
  });
  afterEach(() => jest.restoreAllMocks());
  const edit = (row: number) => {
    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_more_options' })[row]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'com_ui_edit' }));
  };

  it('opens the project settings dialog and saves the updated name', async () => {
    renderSection();
    edit(0);
    const dialog = screen.getByRole('dialog', { name: 'com_ui_project_settings' });
    const name = within(dialog).getByRole('textbox', { name: 'com_ui_name' });
    expect(name).toHaveValue('Home');

    fireEvent.change(name, { target: { value: 'Updated Home' } });
    const patch = jest
      .spyOn(request, 'patch')
      .mockResolvedValue({ ...mockProjects[0], name: 'Updated Home' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith('/api/projects/p1', {
        name: 'Updated Home',
      }),
    );
  });

  it.each([
    [0, 'Home'],
    [1, 'Guardrails'],
  ] as const)('opens the settings dialog populated for row %i', (row, name) => {
    renderSection();
    edit(row);
    const dialog = screen.getByRole('dialog', { name: 'com_ui_project_settings' });
    expect(within(dialog).getByRole('textbox', { name: 'com_ui_name' })).toHaveValue(name);
  });

  it('restores focus to the row More options trigger when settings closes on Escape', async () => {
    renderSection();
    edit(0);
    const dialog = screen.getByRole('dialog', { name: 'com_ui_project_settings' });
    const name = within(dialog).getByRole('textbox', { name: 'com_ui_name' });
    fireEvent.keyDown(name, { key: 'Escape' });

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'com_ui_project_settings' })).toBeNull(),
    );
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'com_ui_more_options' })[0]).toHaveFocus(),
    );
  });
});

describe('projects others share', () => {
  const rows = () =>
    screen
      .getAllByRole('button')
      .filter((button) => button.hasAttribute('aria-expanded') && button.closest('li') != null)
      .flatMap((button) => button.getAttribute('aria-label') ?? [])
      .filter((name) => name !== 'com_ui_more_options');
  const open = (row: number) =>
    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_more_options' })[row]);

  afterEach(() => {
    mockListed.current = mockProjects;
    mockShared.current = [];
  });

  it('get rows of their own after the own ones, however many of those there are', () => {
    mockListed.current = Array.from({ length: 9 }, (_, index) => ({
      _id: `own-${index}`,
      name: `Own ${index}`,
    }));
    mockShared.current = Array.from({ length: 6 }, (_, index) => ({
      _id: `team-${index}`,
      name: `Team ${index}`,
      owner: 'Olga',
    }));
    renderSection();
    expect(rows()).toEqual(
      ['Own', 'Team'].flatMap((name) => [0, 1, 2, 3, 4].map((index) => `${name} ${index}`)),
    );
  });

  it('say that they are shared, and offer nothing that is the owner’s to do', () => {
    mockListed.current = mockProjects.slice(0, 1);
    mockShared.current = [
      { _id: 'team', name: 'Team plan', owner: 'Olga' },
      { _id: 'nameless', name: 'Nameless', owner: '' },
    ];
    renderSection();
    const row = (name: string) => screen.getByRole('button', { name });
    expect(row('Home')).not.toHaveAccessibleDescription();
    expect(row('Team plan')).toHaveAccessibleDescription('com_ui_project_shared_by');
    expect(row('Nameless')).toHaveAccessibleDescription('com_ui_project_shared_with_you');

    open(1);
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0);
    expect(screen.queryByRole('menuitem', { name: 'com_ui_delete' })).not.toBeInTheDocument();
  });
});

describe('ProjectsSection without PROJECTS.CREATE', () => {
  afterEach(() => {
    mockListed.current = mockProjects;
    mockProjectsAccess.current = { loaded: true, canUse: true, canCreate: true };
  });

  it('offers to create the first project only to a role that may', () => {
    mockListed.current = [];
    renderSection();
    expect(screen.getByRole('button', { name: 'com_ui_new_project' })).toBeInTheDocument();
  });

  it('says there are no projects instead of offering one it would refuse', () => {
    mockListed.current = [];
    mockProjectsAccess.current = { loaded: true, canUse: true, canCreate: false };
    renderSection();

    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();
    expect(screen.getByText('com_ui_no_projects')).toBeInTheDocument();
  });

  it('keeps listing existing projects', () => {
    mockProjectsAccess.current = { loaded: true, canUse: true, canCreate: false };
    renderSection();

    expect(screen.getByText('Home')).toBeInTheDocument();
  });
});
