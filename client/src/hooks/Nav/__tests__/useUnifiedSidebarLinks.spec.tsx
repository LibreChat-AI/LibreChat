import { renderHook, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import useUnifiedSidebarLinks from '../useUnifiedSidebarLinks';

let mockCanUse = true;
let mockPresentation: 'panel' | 'workspace' = 'panel';

jest.mock('recoil', () => ({
  ...jest.requireActual('recoil'),
  useRecoilValue: () => undefined,
}));
jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: () => ({ data: { expiresAt: undefined } }),
}));
jest.mock('~/data-provider', () => ({
  useGetEndpointsQuery: () => ({ data: {} }),
  useInsightsAccessQuery: () => ({ data: undefined, isLoading: false }),
  useGetStartupConfig: () => ({
    data: { interface: { sidebarPresentation: mockPresentation } },
    isSuccess: true,
  }),
}));
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: { id: 'user' } }),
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
