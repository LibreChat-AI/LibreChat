import { createElement } from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import useUnifiedSidebarLinks from '../useUnifiedSidebarLinks';

let mockUser: { id: string; role: string; tspiRole?: string } | undefined;
let mockStartup: Record<string, unknown> = {};

jest.mock('~/hooks', () => ({ useAuthContext: () => ({ user: mockUser }) }));
jest.mock('~/hooks/Nav/useSideNavLinks', () => () => []);
jest.mock('~/components/SidePanel/TspiKnowledge', () => ({ KnowledgePanel: () => null }));
jest.mock('~/components/UnifiedSidebar/ConversationsSection', () => () => null);
jest.mock('librechat-data-provider/react-query', () => ({
  useUserKeyQuery: () => ({ data: { expiresAt: undefined } }),
}));
jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  useGetEndpointsQuery: () => ({ data: {} }),
  useInsightsAccessQuery: () => ({ data: undefined, isLoading: false }),
}));

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(RecoilRoot, null, createElement(MemoryRouter, null, children));

const ids = () =>
  renderHook(() => useUnifiedSidebarLinks(), { wrapper }).result.current.map((l) => l.id);

describe('useUnifiedSidebarLinks: Add to TSPI knowledge', () => {
  beforeEach(() => {
    mockStartup = { tspiKnowledgeUploads: true };
  });

  it.each(['clinician', 'reviewer'])('shows the panel to a %s', (tspiRole) => {
    mockUser = { id: 'u', role: 'USER', tspiRole };
    expect(ids()).toContain('tspi-knowledge');
  });

  it.each(['patient', 'clinic_staff', 'auditor', undefined])('hides it from %s', (tspiRole) => {
    mockUser = { id: 'u', role: 'USER', tspiRole };
    expect(ids()).not.toContain('tspi-knowledge');
  });

  it('hides it when knowledge uploads are turned off', () => {
    mockUser = { id: 'u', role: 'USER', tspiRole: 'clinician' };
    mockStartup = { tspiKnowledgeUploads: false };
    expect(ids()).not.toContain('tspi-knowledge');
  });
});
