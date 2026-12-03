import { RecoilRoot } from 'recoil';
import { renderHook } from '@testing-library/react';
import type { TPullRequestConnection, TStartupConfig, TUser } from 'librechat-data-provider';
import type { PropsWithChildren } from 'react';
import { useSettingsContext } from '../context';

type LegacyProviderUser = Omit<TUser, 'provider'> & { provider?: string | null };

let mockUser: LegacyProviderUser | undefined;
let mockStartup: Partial<TStartupConfig> | undefined;
let mockConnection: TPullRequestConnection | undefined;
let mockAgentsConfig:
  | { capabilities: string[]; channels?: { enabled?: boolean; discord?: { enabled?: boolean } } }
  | undefined;
let mockDiscordApps = { available: false, hasApplications: false };

jest.mock('~/components/Channels/discord/queries', () => ({
  useDiscordApplications: () => mockDiscordApps,
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: mockUser }),
  useHasAccess: () => false,
  useGetAgentsConfig: () => ({ agentsConfig: mockAgentsConfig }),
}));

jest.mock('~/hooks/usePersonalizationAccess', () => () => ({
  hasAnyPersonalizationFeature: false,
  hasMemoryOptOut: false,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: mockStartup }),
  usePullRequestConnectionStatus: () => mockConnection,
}));

jest.mock('../../SettingsTabs/ProviderKeys/useProviderKeys', () => () => []);

const baseUser: Omit<TUser, 'provider'> = {
  id: 'user-1',
  username: 'policy-user',
  email: 'policy-user@example.com',
  name: 'Policy User',
  avatar: '',
  role: 'USER',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const wrapper = ({ children }: PropsWithChildren) => <RecoilRoot>{children}</RecoilRoot>;

function policyProviderFor(user: LegacyProviderUser | undefined): boolean {
  mockUser = user;
  return renderHook(() => useSettingsContext(), { wrapper }).result.current
    .isTwoFactorPolicyProvider;
}

const userWith = (provider: string | null | undefined): LegacyProviderUser => ({
  ...baseUser,
  provider,
});

describe('useSettingsContext two-factor policy scope', () => {
  afterEach(() => {
    mockUser = undefined;
  });

  it.each(['local', 'ldap', null, undefined])(
    'derives the policy capability from an authenticated user with provider %s',
    (provider) => {
      expect(policyProviderFor(userWith(provider))).toBe(true);
    },
  );

  it('keeps a legacy user document with no provider field eligible', () => {
    expect(policyProviderFor(baseUser)).toBe(true);
  });

  it.each(['openid', 'google', 'saml'])(
    'withholds the policy capability from federated provider %s',
    (provider) => {
      expect(policyProviderFor(userWith(provider))).toBe(false);
    },
  );

  it('withholds the policy capability when no authenticated user is loaded', () => {
    expect(policyProviderFor(undefined)).toBe(false);
  });
});

describe('useSettingsContext connected accounts', () => {
  afterEach(() => {
    mockStartup = undefined;
    mockConnection = undefined;
  });

  const hasConnect = () =>
    renderHook(() => useSettingsContext(), { wrapper }).result.current.hasPullRequestConnect;

  it('offers the section when the deployment advertises an app, before the status loads', () => {
    mockStartup = { pullRequestsConnect: 'github' };
    expect(hasConnect()).toBe(true);
  });

  it('hides the section once the server says no app is configured', () => {
    mockStartup = { pullRequestsConnect: 'github' };
    mockConnection = { configured: false, connected: false };
    expect(hasConnect()).toBe(false);
  });

  it('keeps the section while a stored grant outlives its app', () => {
    mockStartup = { pullRequestsConnect: 'github' };
    mockConnection = { configured: false, connected: true };
    expect(hasConnect()).toBe(true);
  });

  it('offers the section for a surviving grant when no app is advertised any more', () => {
    mockStartup = { pullRequestsEnabled: true };
    mockConnection = { configured: false, connected: true };
    expect(hasConnect()).toBe(true);
  });

  it('never offers the section when the deployment advertises no app', () => {
    mockConnection = { configured: true, provider: 'github', connected: false };
    expect(hasConnect()).toBe(false);
  });
});

describe('useSettingsContext session rail auto-open', () => {
  afterEach(() => {
    mockStartup = undefined;
  });

  const allowed = (): boolean =>
    renderHook(() => useSettingsContext(), { wrapper }).result.current.sessionRailAutoOpenAllowed;

  it('withholds the switch until the deployment has answered', () => {
    mockStartup = undefined;
    expect(allowed()).toBe(false);
  });

  it('offers the switch by default', () => {
    mockStartup = { interface: {} } as Partial<TStartupConfig>;
    expect(allowed()).toBe(true);
  });

  it.each([{ sessionRail: false }, { sessionRailAutoOpen: false }])(
    'withholds the switch when the deployment sets %o',
    (ui) => {
      mockStartup = { interface: ui } as Partial<TStartupConfig>;
      expect(allowed()).toBe(false);
    },
  );
});

describe('useSettingsContext discord management', () => {
  afterEach(() => {
    mockAgentsConfig = undefined;
    mockDiscordApps = { available: false, hasApplications: false };
  });

  const canManage = (): boolean =>
    renderHook(() => useSettingsContext(), { wrapper }).result.current.discordManagement === true;

  it('shows management when Discord is enabled and the applications lookup is authorized', () => {
    mockAgentsConfig = {
      capabilities: [],
      channels: { enabled: true, discord: { enabled: true } },
    };
    mockDiscordApps = { available: true, hasApplications: false };
    expect(canManage()).toBe(true);
  });

  it('keeps management visible for cleanup when Discord is disabled but stored applications exist', () => {
    mockAgentsConfig = {
      capabilities: [],
      channels: { enabled: false, discord: { enabled: false } },
    };
    mockDiscordApps = { available: true, hasApplications: true };
    expect(canManage()).toBe(true);
  });

  it('hides management when Discord is disabled and no stored applications exist', () => {
    mockAgentsConfig = {
      capabilities: [],
      channels: { enabled: false, discord: { enabled: false } },
    };
    mockDiscordApps = { available: true, hasApplications: false };
    expect(canManage()).toBe(false);
  });

  it('hides management when the applications lookup is unauthorized', () => {
    mockAgentsConfig = {
      capabilities: [],
      channels: { enabled: true, discord: { enabled: true } },
    };
    mockDiscordApps = { available: false, hasApplications: true };
    expect(canManage()).toBe(false);
  });
});
