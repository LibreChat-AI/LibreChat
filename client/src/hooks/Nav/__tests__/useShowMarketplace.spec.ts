import { renderHook } from '@testing-library/react';
import { PermissionTypes } from 'librechat-data-provider';
import useShowMarketplace from '../useShowMarketplace';

let mockV2 = false;

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { marketplaceV2: mockV2 } }),
}));
jest.mock('~/hooks', () => {
  const { createContext } = jest.requireActual('react');
  return {
    AuthContext: createContext({ isAuthenticated: true, user: { role: 'PROMPTS_ONLY' } }),
    /** A role with marketplace access and no agent access. */
    useHasAccess: ({ permissionType }: { permissionType: string }) =>
      permissionType !== PermissionTypes.AGENTS,
  };
});

describe('useShowMarketplace', () => {
  it('shows the entry to a role without agent access only when Marketplace v2 is on', () => {
    mockV2 = false;
    expect(renderHook(() => useShowMarketplace()).result.current).toBe(false);

    mockV2 = true;
    expect(renderHook(() => useShowMarketplace()).result.current).toBe(true);
  });
});
