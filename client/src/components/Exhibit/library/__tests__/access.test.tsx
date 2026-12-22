import { renderHook } from '@testing-library/react';
import { PermissionTypes, SystemRoles, roleDefaults } from 'librechat-data-provider';
import type { TUser } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TAuthContext } from '~/common';
import { AuthContext } from '~/hooks/AuthContext';
import useLibraryAccess from '../access';

let mockStartup: { exhibitsEnabled?: boolean; exhibitsPublicLinks?: boolean } | undefined;
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: mockStartup }) }));

const user: TUser = {
  id: 'user',
  username: 'ana',
  email: 'ana@example.com',
  name: 'Ana',
  avatar: '',
  role: SystemRoles.USER,
  provider: 'local',
  createdAt: '',
  updatedAt: '',
};

const read = (use: boolean | null) => {
  const role = roleDefaults[SystemRoles.USER];
  const granted = (USE: boolean) => ({
    ...role,
    permissions: {
      ...role.permissions,
      [PermissionTypes.ARTIFACTS]: { ...role.permissions[PermissionTypes.ARTIFACTS], USE },
    },
  });
  const auth: TAuthContext = {
    user,
    token: 'token',
    isAuthenticated: true,
    isAuthReady: true,
    error: undefined,
    login: jest.fn(),
    logout: jest.fn(),
    completeAuthentication: jest.fn(),
    setError: jest.fn(),
    roles: use === null ? {} : { [SystemRoles.USER]: granted(use) },
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>
  );
  return renderHook(() => useLibraryAccess(), { wrapper }).result.current;
};

it('needs the role and a server that has the library', () => {
  mockStartup = { exhibitsEnabled: true };
  expect(read(true)).toEqual({ loaded: true, canUse: true, publicLinks: false });
  expect(read(false)).toEqual({ loaded: true, canUse: false, publicLinks: false });
  mockStartup = {};
  expect(read(true)).toEqual({ loaded: true, canUse: false, publicLinks: false });
});

it('waits for both answers', () => {
  mockStartup = undefined;
  expect(read(true)).toEqual({ loaded: false, canUse: false, publicLinks: false });
  mockStartup = { exhibitsEnabled: true };
  expect(read(null)).toEqual({ loaded: false, canUse: false, publicLinks: false });
});

it('says whether the server offers public links', () => {
  mockStartup = { exhibitsEnabled: true, exhibitsPublicLinks: true };
  expect(read(true)).toEqual({ loaded: true, canUse: true, publicLinks: true });
});
