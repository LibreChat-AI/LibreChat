import { Provider, createStore } from 'jotai';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { sidebarPresentationAtom } from '~/store/sidebarPresentation';
import useWorkspacePresentation from '../useWorkspacePresentation';

let mockConfigured: 'panel' | 'workspace' | undefined;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: { sidebarPresentation: mockConfigured } } }),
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
});
