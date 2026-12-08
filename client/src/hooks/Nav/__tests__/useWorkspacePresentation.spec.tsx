import { Provider, createStore } from 'jotai';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import useWorkspacePresentation from '../useWorkspacePresentation';

let mockConfigured: 'panel' | 'workspace' | undefined;
let mockLoading = false;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: mockLoading ? undefined : { interface: { sidebarPresentation: mockConfigured } },
    isSuccess: !mockLoading,
  }),
}));

function run(preference: 'panel' | 'workspace') {
  const store = createStore();
  store.set(sidebarPresentationAtom, preference);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return renderHook(() => useWorkspacePresentation(), { wrapper }).result.current;
}

describe('useWorkspacePresentation', () => {
  beforeEach(() => {
    mockConfigured = undefined;
    mockLoading = false;
    delete window.__LIBRECHAT_CONFIG__;
  });

  afterEach(() => {
    delete window.__LIBRECHAT_CONFIG__;
  });

  it("follows the person's preference", () => {
    expect(run('workspace')).toBe(true);
    expect(run('panel')).toBe(false);
  });

  it('lets the deployment decide when it names a presentation', () => {
    mockConfigured = 'panel';
    expect(run('workspace')).toBe(false);
    mockConfigured = 'workspace';
    expect(run('panel')).toBe(true);
  });

  it('uses the HTML shell bootstrap before /api/config resolves and prefers resolved config afterwards', () => {
    mockLoading = true;
    window.__LIBRECHAT_CONFIG__ = { sidebarPresentation: 'workspace' };
    expect(run('panel')).toBe(true);

    window.__LIBRECHAT_CONFIG__ = { sidebarPresentation: 'panel' };
    expect(run('workspace')).toBe(false);

    // Once /api/config resolves without an override, the browser preference wins over the shell.
    mockLoading = false;
    mockConfigured = undefined;
    window.__LIBRECHAT_CONFIG__ = { sidebarPresentation: 'workspace' };
    expect(run('panel')).toBe(false);
  });
});
