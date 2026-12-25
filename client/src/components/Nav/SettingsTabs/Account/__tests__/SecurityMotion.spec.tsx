import React, { useEffect, useState } from 'react';
import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { act, render, screen, within } from '@testing-library/react';
import type { TPasskey, TUser } from 'librechat-data-provider';
import TwoFactorAuthentication from '../TwoFactorAuthentication';
import { DisablePhase } from '../TwoFactorPhases/DisablePhase';
import BackupCodesItem from '../BackupCodesItem';
import Passkeys from '../Passkeys/Passkeys';

const mockShowToast = jest.fn();
const mockEnableMutate = jest.fn();
const mockVerifyMutate = jest.fn();
const mockConfirmMutate = jest.fn();
const mockDisableMutate = jest.fn();
const mockRegenerateMutate = jest.fn();
let mockUser: Partial<TUser> = {
  id: 'user-1',
  provider: 'local',
  twoFactorEnabled: false,
  backupCodes: [],
};
let mockPasskeys: TPasskey[] = [];
const mockPasskeyListeners = new Set<() => void>();
const mockUsePasskeysQuery = jest.fn();

function updateMockPasskeys(next: TPasskey[]) {
  mockPasskeys = next;
  mockPasskeyListeners.forEach((listener) => listener());
}

function useMockPasskeysQuery() {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    mockPasskeyListeners.add(listener);
    return () => {
      mockPasskeyListeners.delete(listener);
    };
  }, []);
  return {
    data: { passkeys: mockPasskeys },
    isLoading: false,
    isError: false,
  };
}

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({
    data: { maxPasskeysPerUser: 20, twoFactorAuthenticationRequired: false },
    refetch: jest.fn(),
  }),
  useEnableTwoFactorMutation: () => ({ mutate: mockEnableMutate, isLoading: false }),
  useVerifyTwoFactorMutation: () => ({ mutate: mockVerifyMutate, isLoading: false }),
  useConfirmTwoFactorMutation: () => ({ mutate: mockConfirmMutate, isLoading: false }),
  useDisableTwoFactorMutation: () => ({ mutate: mockDisableMutate, isLoading: false }),
  useRegenerateBackupCodesMutation: () => ({ mutate: mockRegenerateMutate, isLoading: false }),
  usePasskeysQuery: () => mockUsePasskeysQuery(),
  useRenamePasskeyMutation: () => ({ mutate: jest.fn() }),
  useDeletePasskeyMutation: () => ({ mutateAsync: jest.fn() }),
}));

jest.mock('~/hooks/Auth/usePasskey', () => ({
  isPasswordRejection: () => false,
  usePasskeyRegistration: () => ({
    registerPasskey: jest.fn(),
    isRegistering: false,
    passwordErrorKey: null,
    clearPasswordError: jest.fn(),
  }),
}));

jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: mockUser, logout: jest.fn() }),
  useLocalize: () => (key: string) => key,
}));

describe('Account security motion hygiene', () => {
  const originalElementFromPoint = document.elementFromPoint;

  beforeAll(() => {
    if (!document.elementFromPoint) {
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        value: jest.fn(() => null),
      });
    }
  });

  afterAll(() => {
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: originalElementFromPoint,
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = {
      id: 'user-1',
      provider: 'local',
      twoFactorEnabled: false,
      backupCodes: [],
    };
    mockPasskeys = [];
    mockUsePasskeysQuery.mockImplementation(useMockPasskeysQuery);
  });

  it('keeps the 2FA dialog header mounted without duplicate phases or stagger across setup steps', async () => {
    const user = userEvent.setup();
    mockEnableMutate.mockImplementation((_payload, opts) => {
      opts.onSuccess({
        otpauthUrl: 'otpauth://totp/LibreChat:test?secret=JBSWY3DPEHPK3PXP&issuer=LibreChat',
        backupCodes: ['code-1', 'code-2', 'code-3', 'code-4'],
      });
    });
    mockVerifyMutate.mockImplementation((_payload, opts) => opts.onSuccess({}));
    mockConfirmMutate.mockImplementation((_payload, opts) => opts.onSuccess({}));

    render(
      <RecoilRoot>
        <TwoFactorAuthentication />
      </RecoilRoot>,
    );

    await user.click(screen.getByRole('button', { name: 'com_ui_2fa_enable' }));
    const dialogRoot = document.getElementById('two-factor-authentication-dialog');
    expect(dialogRoot).not.toBeNull();
    const titleNode = within(dialogRoot as HTMLElement).getByRole('heading', { level: 2 });

    // Initial open does not stack a phase entrance animation inside OGDialogContent.
    expect(screen.getByTestId('two-factor-phase-setup')).not.toHaveAttribute(
      'data-settings-security-motion',
    );

    await user.click(screen.getByRole('button', { name: 'com_ui_generate_qrcode' }));
    expect(document.querySelectorAll('#two-factor-authentication-dialog')).toHaveLength(1);
    expect(within(dialogRoot as HTMLElement).getByRole('heading', { level: 2 })).toBe(titleNode);
    expect(screen.queryByTestId('two-factor-phase-setup')).not.toBeInTheDocument();
    expect(screen.getByTestId('two-factor-phase-qr')).toHaveAttribute(
      'data-settings-security-motion',
      'phase',
    );

    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    expect(screen.queryByTestId('two-factor-phase-qr')).not.toBeInTheDocument();
    expect(screen.getByTestId('two-factor-phase-verify')).toHaveAttribute(
      'data-settings-security-motion',
      'phase',
    );

    const otpInput = within(screen.getByTestId('two-factor-phase-verify')).getByRole('textbox');
    await user.type(otpInput, '123456');
    await user.click(screen.getByRole('button', { name: 'com_ui_verify' }));

    const backupPhase = screen.getByTestId('two-factor-phase-backup');
    expect(backupPhase).toHaveAttribute('data-settings-security-motion', 'phase');
    for (const code of ['code-1', 'code-2', 'code-3', 'code-4']) {
      const codeNode = within(backupPhase).getByText(code).closest('div.rounded-lg');
      expect(codeNode).not.toHaveAttribute('style');
    }
  });

  it('omits transition-all on DisablePhase submit button', () => {
    render(<DisablePhase onDisable={jest.fn()} isDisabling={false} />);
    expect(screen.getByRole('button', { name: 'com_ui_2fa_disable' })).not.toHaveClass(
      'transition-all',
    );
  });

  it('renders BackupCodesItem without open stagger and fades the list container on regenerate', async () => {
    const user = userEvent.setup();
    const createObjectURL = jest.fn(() => 'blob:test');
    const revokeObjectURL = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    mockUser = {
      id: 'user-1',
      provider: 'local',
      twoFactorEnabled: false,
      backupCodes: [
        { codeHash: 'hash-1', used: false, usedAt: null },
        { codeHash: 'hash-2', used: true, usedAt: new Date('2026-10-01T00:00:00.000Z') },
      ],
    };
    mockRegenerateMutate.mockImplementation((_payload, opts) => {
      opts.onSuccess({
        backupCodes: ['new-1', 'new-2'],
        backupCodesHash: [
          { codeHash: 'hash-3', used: false, usedAt: null },
          { codeHash: 'hash-4', used: false, usedAt: null },
        ],
      });
    });

    try {
      render(
        <RecoilRoot>
          <BackupCodesItem />
        </RecoilRoot>,
      );

      await user.click(screen.getByRole('button', { name: 'com_ui_manage' }));
      const list = screen.getByRole('list');
      expect(list).not.toHaveAttribute('data-settings-security-motion');
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(item).not.toHaveAttribute('style');
      }

      await user.click(screen.getByRole('button', { name: 'com_ui_regenerate_backup' }));
      expect(screen.getByRole('list')).toHaveAttribute('data-settings-security-motion', 'fade');
    } finally {
      clickSpy.mockRestore();
    }
  });

  it('animates only passkeys enrolled after dialog open and leaves initial rows static', async () => {
    const user = userEvent.setup();
    mockPasskeys = [
      {
        id: 'pk-initial',
        name: 'Initial Key',
        deviceType: 'multiDevice',
        backedUp: true,
        transports: ['internal'],
        createdAt: '2026-10-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ];

    render(<Passkeys />);
    await user.click(screen.getByRole('button', { name: 'com_ui_passkeys' }));

    const dialog = screen.getByRole('dialog', { name: 'com_ui_passkeys' });
    const initialRow = within(dialog).getByText('Initial Key').closest('li');
    expect(initialRow).not.toHaveAttribute('data-settings-security-motion');
    expect(initialRow).not.toHaveAttribute('style');

    act(() => {
      updateMockPasskeys([
        {
          id: 'pk-added',
          name: 'New Key',
          deviceType: 'multiDevice',
          backedUp: false,
          transports: ['internal'],
          createdAt: '2026-12-04T00:00:00.000Z',
          lastUsedAt: null,
        },
        ...mockPasskeys,
      ]);
    });

    const addedRow = within(dialog).getByText('New Key').closest('li');
    const existingRow = within(dialog).getByText('Initial Key').closest('li');
    expect(addedRow).toHaveAttribute('data-settings-security-motion', 'item');
    expect(existingRow).not.toHaveAttribute('data-settings-security-motion');
    expect(addedRow).not.toHaveAttribute('style');
  });
});
