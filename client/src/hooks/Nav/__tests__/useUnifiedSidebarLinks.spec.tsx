import { renderHook, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import useUnifiedSidebarLinks from '../useUnifiedSidebarLinks';

let mockCanUse = true;
let mockCanUseLibrary = false;
let mockPresentation: 'panel' | 'workspace' = 'panel';
let mockRole = 'USER';
let mockConfig: Record<string, unknown> = {};

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: () => undefined,
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: () => ({ data: { expiresAt: undefined } }),
}));
let mockAccessStatus: number | null = null;
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: {} }),
  /** The server grants whoever the client asks for, so the link shows what the client asks. */
  useInsightsAccessQuery: (_userId: string, config?: { enabled?: boolean }) =>
    mockAccessStatus != null
      ? {
          data: undefined,
          error: { response: { status: mockAccessStatus } },
          isLoading: false,
          isError: true,
        }
      : {
          data: config?.enabled ? { access: true, scopes: ['agents'] } : undefined,
          isLoading: false,
          isError: false,
        },
  useGetStartupConfig: () => ({
    data: {
      ...mockConfig,
      interface: {
        sidebarPresentation: mockPresentation,
        ...(mockConfig.interface as Record<string, unknown>),
      },
    },
    isSuccess: true,
  }),
}));
jest.mock('~/components/Exhibit/library/access', () => ({
  ...jest.requireActual('~/components/Exhibit/library/access'),
  __esModule: true,
  default: () => ({ loaded: true, canUse: mockCanUseLibrary }),
}));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'user', role: mockRole } }),
  useProjectsAccess: () => ({ loaded: true, canUse: mockCanUse, canCreate: mockCanUse }),
}));
jest.mock('~/hooks/Nav/useSideNavLinks', () => ({
  __esModule: true,
  default: () => [{ id: 'agents', title: 'com_ui_agents', icon: () => null }],
}));
jest.mock('~/components/UnifiedSidebar/ConversationsSection', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('~/lib/assets/lazy', () => ({ lazyWithRecovery: () => () => null }));

function render(path = '/c/new') {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
  );
  return renderHook(() => ({ links: useUnifiedSidebarLinks(), location: useLocation() }), {
    wrapper,
  });
}

describe('Artifacts sidebar link', () => {
  afterEach(() => {
    mockCanUseLibrary = false;
    mockPresentation = 'panel';
  });

  it.each(['panel', 'workspace'] as const)('opens the library as a page from the %s', (kind) => {
    mockCanUse = true;
    mockCanUseLibrary = true;
    mockPresentation = kind;
    const { result } = render();
    const link = result.current.links[2];
    expect(link).toMatchObject({ id: 'artifacts', title: 'com_ui_exhibits' });
    expect(link.Component).toBeUndefined();
    act(() => link.onClick?.());
    expect(result.current.location.pathname).toBe('/workspace/artifacts');
  });

  it('is not there without access', () => {
    const { result } = render();
    expect(result.current.links.map(({ id }) => id)).not.toContain('artifacts');
  });
});

describe('Projects sidebar link', () => {
  beforeEach(() => {
    mockCanUse = true;
    mockPresentation = 'panel';
  });

  it('sits next to Chats and opens the projects list as a side panel', () => {
    const { result } = render();
    expect(result.current.links.map((link) => link.id)).toEqual([
      'conversations',
      'projects',
      'agents',
    ]);
    expect(result.current.links[1].Component).toBeDefined();
    act(() => result.current.links[1].onClick?.());
    expect(result.current.location.pathname).toBe('/c/new');
  });

  it('opens the projects list as a page with workspace presentation', () => {
    mockPresentation = 'workspace';
    const { result } = render();
    expect(result.current.links.map((link) => link.id)).toEqual([
      'conversations',
      'projects',
      'agents',
    ]);
    act(() => result.current.links[1].onClick?.());
    expect(result.current.location.pathname).toBe('/workspace/projects');
  });

  it('returns from a project to the list', () => {
    mockPresentation = 'workspace';
    const { result } = render('/workspace/projects/abc');
    act(() => result.current.links[1].onClick?.());
    expect(result.current.location.pathname).toBe('/workspace/projects');
  });

  it('is hidden for a role without Chat Projects access', () => {
    mockCanUse = false;
    const { result } = render();
    expect(result.current.links.map((link) => link.id)).toEqual(['conversations', 'agents']);
  });
});

describe('Insights sidebar link', () => {
  beforeEach(() => {
    mockCanUse = true;
    mockPresentation = 'panel';
    mockRole = 'USER';
    mockConfig = {};
  });

  const ids = () => render().result.current.links.map((link) => link.id);

  it('shows for an administrator without ENABLE_INSIGHTS, unless interface.insights is false', () => {
    mockRole = 'ADMIN';
    expect(ids()).toContain('insights');

    mockConfig = { interface: { insights: false } };
    expect(ids()).not.toContain('insights');
  });

  it('keeps the section when the access lookup fails, but not when it is refused', () => {
    mockRole = 'ADMIN';
    mockAccessStatus = 500;
    expect(ids()).toContain('insights');
    mockAccessStatus = 403;
    expect(ids()).not.toContain('insights');
    mockAccessStatus = null;
  });

  it('stays off for everyone else until ENABLE_INSIGHTS is on', () => {
    expect(ids()).not.toContain('insights');

    mockConfig = { insightsEnabled: true };
    expect(ids()).toContain('insights');
  });
});
