import React from 'react';
import { ResourceType } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import GenericGrantAccessDialog from '../GenericGrantAccessDialog';
import translationEn from '~/locales/en/translation.json';

const mockShowToast = jest.fn();
const mockLocalize = jest.fn((key: string) => key);
const mockRefetchPermissions = jest.fn();
const mockUseResourcePermissionState = jest.fn();
const mockUseAuthContext = jest.fn(() => ({ user: { id: 'me', role: 'ADMIN' } }));
const allScopes = () => ({
  scoped: true,
  types: ['user', 'group', 'role'],
  everyone: true,
  filter: null,
  canGrant: () => true,
});
const mockUseShareScopes = jest.fn(allScopes);

const config = {
  defaultViewerRoleId: 'viewer',
  defaultOwnerRoleId: 'owner',
  getShareMessage: () => 'Share Agent',
  getResourceUrl: () => 'http://localhost/agent/1',
  getCopyUrlMessage: () => 'Copied',
};

const baseState = (overrides: Record<string, unknown> = {}) => ({
  config,
  permissionsData: { principals: [], public: false },
  isLoadingPermissions: false,
  isFetchingPermissions: false,
  permissionsError: null,
  refetchPermissions: mockRefetchPermissions,
  updatePermissionsMutation: { isLoading: false, mutateAsync: jest.fn() },
  currentShares: [],
  currentIsPublic: false,
  currentPublicRole: 'viewer',
  isPublic: false,
  setIsPublic: jest.fn(),
  publicRole: 'viewer',
  setPublicRole: jest.fn(),
  ...overrides,
});

jest.mock('~/hooks', () => ({
  useAuthContext: () => mockUseAuthContext(),
  useLocalize: () => mockLocalize,
  useResourcePermissionState: (...args: unknown[]) => mockUseResourcePermissionState(...args),
  useShareScopes: () => mockUseShareScopes(),
  useCopyToClipboard: () => jest.fn(),
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockShowToast }),
}));

jest.mock('../PeoplePicker/UnifiedPeopleSearch', () => ({
  __esModule: true,
  default: () => <div data-testid="unified-people-search" />,
}));
jest.mock('../PublicSharingToggle', () => ({
  __esModule: true,
  default: () => <div data-testid="public-toggle" />,
}));
jest.mock('../PeoplePicker', () => ({
  __esModule: true,
  SelectedPrincipalsList: ({
    principles,
    onRemoveHandler,
  }: {
    principles: Array<{ type: string; id?: string; name?: string }>;
    onRemoveHandler: (key: string) => void;
  }) => (
    <ul data-testid="principals-list">
      {principles.map((principal) => (
        <li key={principal.name}>
          {principal.name}
          <button
            type="button"
            aria-label={`remove ${principal.name}`}
            onClick={() => onRemoveHandler(`${principal.type}-${principal.id}`)}
          />
        </li>
      ))}
    </ul>
  ),
}));

const renderDialog = (
  onGrantAccess?: React.ComponentProps<typeof GenericGrantAccessDialog>['onGrantAccess'],
) =>
  render(
    <GenericGrantAccessDialog
      resourceDbId="agent-db-1"
      resourceId="agent-1"
      resourceName="Test Agent"
      resourceType={ResourceType.AGENT}
      onGrantAccess={onGrantAccess}
    />,
  );

describe('GenericGrantAccessDialog - permissions load failure', () => {
  beforeEach(() => {
    mockLocalize.mockReset().mockImplementation((key: string) => key);
    mockUseResourcePermissionState.mockReset();
    mockRefetchPermissions.mockReset();
    mockUseAuthContext.mockReturnValue({ user: { id: 'me', role: 'ADMIN' } });
    mockUseShareScopes.mockImplementation(allScopes);
  });

  it('renders a compact alert button (not the share trigger, not raw text) when permissions fail to load', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsError: new Error('boom'), permissionsData: undefined }),
    );

    const { container } = renderDialog();

    expect(
      screen.getByRole('button', { name: /com_ui_permissions_failed_load/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^com_ui_share_var/ })).not.toBeInTheDocument();
    expect(container.querySelector('.spinner')).not.toBeInTheDocument();
  });

  it('retries the permissions fetch when the alert button is clicked', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsError: new Error('boom'), permissionsData: undefined }),
    );

    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: /com_ui_permissions_failed_load/ }));
    expect(mockRefetchPermissions).toHaveBeenCalledTimes(1);
  });

  it('shows a spinner instead of the alert icon while refetching', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsError: new Error('boom'),
        permissionsData: undefined,
        isFetchingPermissions: true,
      }),
    );

    const { container } = renderDialog();

    expect(
      screen.getByRole('button', { name: /com_ui_permissions_failed_load/ }),
    ).toBeInTheDocument();
    expect(container.querySelector('.spinner')).toBeInTheDocument();
  });

  it('renders the normal share trigger and dialog body when permissions load successfully', () => {
    mockUseResourcePermissionState.mockReturnValue(baseState());

    renderDialog();

    expect(
      screen.queryByRole('button', { name: /com_ui_permissions_failed_load/ }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));

    expect(screen.getByTestId('unified-people-search')).toBeInTheDocument();
    expect(screen.getByText('com_ui_share_only_you')).toBeInTheDocument();
    expect(screen.getByTestId('public-toggle')).toBeInTheDocument();
  });

  it('lets a resource say who has access while no person or group is added', () => {
    mockUseResourcePermissionState.mockReturnValue(baseState());
    render(
      <GenericGrantAccessDialog
        resourceDbId="agent-db-1"
        resourceName="Test Agent"
        resourceType={ResourceType.AGENT}
        alone="Anyone with the link"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
    expect(screen.getByText('Anyone with the link')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_share_only_you')).not.toBeInTheDocument();
  });

  it('hides the signed-in user only while their grant is the only ownership path', () => {
    const owner = { type: 'user', id: 'me', name: 'Me', accessRoleId: 'owner' };
    const dustin = { type: 'user', id: 'u-2', name: 'Dustin Healy', accessRoleId: 'viewer' };
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: [owner], public: false },
        currentShares: [owner],
      }),
    );

    const view = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
    expect(screen.getByText('com_ui_share_only_you')).toBeInTheDocument();
    expect(screen.queryByText('Me')).not.toBeInTheDocument();

    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: [owner, dustin], public: false },
        currentShares: [owner, dustin],
      }),
    );
    view.rerender(
      <GenericGrantAccessDialog
        resourceDbId="agent-db-1"
        resourceId="agent-1"
        resourceName="Test Agent"
        resourceType={ResourceType.AGENT}
      />,
    );
    expect(screen.getByText('Dustin Healy')).toBeInTheDocument();
    expect(screen.queryByText('Me')).not.toBeInTheDocument();

    const heir = { ...dustin, accessRoleId: 'owner' };
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: [owner, heir], public: false },
        currentShares: [owner, heir],
      }),
    );
    view.rerender(
      <GenericGrantAccessDialog
        resourceDbId="agent-db-1"
        resourceId="agent-1"
        resourceName="Test Agent"
        resourceType={ResourceType.AGENT}
      />,
    );
    expect(screen.getByText('Me')).toBeInTheDocument();

    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: [owner], public: true },
        currentShares: [owner],
        isPublic: true,
        publicRole: 'owner',
      }),
    );
    view.rerender(
      <GenericGrantAccessDialog
        resourceDbId="agent-db-1"
        resourceId="agent-1"
        resourceName="Test Agent"
        resourceType={ResourceType.AGENT}
      />,
    );
    expect(screen.getByText('Me')).toBeInTheDocument();

    const demoted = { ...owner, accessRoleId: 'viewer' };
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsData: { principals: [demoted], public: false }, currentShares: [] }),
    );
    view.rerender(
      <GenericGrantAccessDialog
        resourceDbId="agent-db-1"
        resourceId="agent-1"
        resourceName="Test Agent"
        resourceType={ResourceType.AGENT}
      />,
    );
    expect(screen.getByText('Me')).toBeInTheDocument();
  });

  it('lets an admin manage agent principals without people picker or public sharing permissions', () => {
    mockUseResourcePermissionState.mockReturnValue(baseState());
    mockUseShareScopes.mockReturnValue({ ...allScopes(), types: [], everyone: false });

    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));

    expect(screen.getByTestId('unified-people-search')).toBeInTheDocument();
    expect(screen.queryByTestId('public-toggle')).not.toBeInTheDocument();
  });

  it('keeps existing grants visible without search when only everyone sharing is enabled', () => {
    mockUseAuthContext.mockReturnValue({ user: { id: 'me', role: 'USER' } });
    const grant = { type: 'group', id: 'group-1', name: 'Team', accessRoleId: 'viewer' };
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: [grant], public: true },
        currentShares: [grant],
        isPublic: true,
        currentIsPublic: true,
      }),
    );
    mockUseShareScopes.mockReturnValue({ ...allScopes(), types: [], canGrant: () => false });

    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByText('Team')).toBeInTheDocument();
    expect(screen.getByTestId('public-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('unified-people-search')).not.toBeInTheDocument();
  });

  describe('a project whose owner may no longer share', () => {
    const owner = { type: 'user', id: 'me', name: 'Me', accessRoleId: 'owner' };
    const dustin = { type: 'user', id: 'u-2', name: 'Dustin Healy', accessRoleId: 'viewer' };
    const open = (shares: object[], isPublic = false, resourceType = ResourceType.PROJECT) => {
      mockUseAuthContext.mockReturnValue({ user: { id: 'me', role: 'USER' } });
      mockUseShareScopes.mockReturnValue({
        ...allScopes(),
        types: [],
        everyone: false,
        canGrant: () => false,
      });
      mockUseResourcePermissionState.mockReturnValue(
        baseState({
          permissionsData: { principals: shares, public: isPublic },
          currentShares: shares,
          currentIsPublic: isPublic,
          isPublic,
        }),
      );
      render(<GenericGrantAccessDialog resourceDbId="p-1" resourceType={resourceType} />);
      const trigger = screen.queryByRole('button', { name: /^com_ui_share_var/ });
      if (trigger) {
        fireEvent.click(trigger);
      }
      return trigger != null;
    };

    it('still lists the members to remove, without a way to add any', () => {
      expect(open([owner, dustin])).toBe(true);
      expect(screen.getByText('Dustin Healy')).toBeInTheDocument();
      expect(screen.queryByTestId('unified-people-search')).not.toBeInTheDocument();
      expect(screen.queryByTestId('public-toggle')).not.toBeInTheDocument();
    });

    it('still offers to turn off access for everyone', () => {
      expect(open([owner], true)).toBe(true);
      expect(screen.getByTestId('public-toggle')).toBeInTheDocument();
    });

    it('stays away without members, and for other resources', () => {
      expect(open([owner])).toBe(false);
      expect(open([owner, dustin], true, ResourceType.SKILL)).toBe(false);
    });

    it('goes by the count it is given, and loads the members once it opens', () => {
      const withCount = (sharedWith: number) => {
        open([]);
        mockUseResourcePermissionState
          .mockReset()
          .mockReturnValue(baseState({ permissionsData: undefined, isLoadingPermissions: true }));
        return render(
          <GenericGrantAccessDialog
            compact
            resourceDbId="p-1"
            resourceType={ResourceType.PROJECT}
            sharedWith={sharedWith}
          />,
        );
      };
      const loads = () => mockUseResourcePermissionState.mock.lastCall[3];

      withCount(0).unmount();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();

      withCount(2);
      const trigger = screen.getByRole('button', { name: /^com_ui_share_var/ });
      expect(trigger).toHaveTextContent('com_ui_shared');
      /** The count takes all users for one, so it cannot tell them from chosen people. */
      expect(trigger).not.toHaveAccessibleName(/com_ui_share_some/);
      expect(loads()).toBe(false);
      fireEvent.click(trigger);
      expect(loads()).toBe(true);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
  });

  const me = { type: 'user', id: 'me', name: 'Me', accessRoleId: 'owner' };
  const other = { type: 'user', id: 'u-2', name: 'Dustin Healy', accessRoleId: 'owner' };
  const team = { type: 'group', id: 'g-1', name: 'Team', accessRoleId: 'viewer' };

  it.each([
    ['the owner alone', [me], false, 'Only you', 'Only you have access'],
    [
      'an admin looking at another owner’s item',
      [other],
      false,
      'Only the owner',
      'Only the owner has access',
    ],
    ['a second owner', [other, me], false, 'Shared', 'Shared with specific people or groups'],
    ['a group', [me, team], false, 'Shared', 'Shared with specific people or groups'],
    ['all users besides a group', [me, team], true, 'All users', 'Shared with all users'],
  ])('says on the button who has access: %s', (_case, shares, isPublic, label, detail) => {
    mockLocalize.mockImplementation((key) => (translationEn as Record<string, string>)[key] ?? key);
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: shares, public: isPublic },
        currentShares: shares,
        currentIsPublic: isPublic,
      }),
    );
    renderDialog();
    expect(screen.getByRole('button', { name: `Share {{0}}: ${detail}` })).toHaveTextContent(
      new RegExp(`^${label}$`),
    );
  });

  it('never calls an artifact private, which may have a public link', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        permissionsData: { principals: [me], public: false },
        currentShares: [me],
      }),
    );
    render(<GenericGrantAccessDialog resourceDbId="a-1" resourceType={ResourceType.ARTIFACT} />);
    expect(screen.getByRole('button', { name: 'com_ui_share_var' })).toHaveTextContent(
      /^com_ui_share$/,
    );
  });

  it('says that a public link opens it, whoever it is shared with', () => {
    for (const shares of [[me], [me, { ...me, id: 'u-2' }]]) {
      mockUseResourcePermissionState.mockReturnValue(
        baseState({
          permissionsData: { principals: shares, public: false },
          currentShares: shares,
        }),
      );
      const { unmount } = render(
        <GenericGrantAccessDialog
          isLinked
          resourceDbId="a-1"
          resourceType={ResourceType.ARTIFACT}
        />,
      );
      expect(
        screen.getByRole('button', { name: 'com_ui_share_var: com_ui_exhibit_public_mark_info' }),
      ).toHaveTextContent(/^com_ui_exhibit_public_mark$/);
      unmount();
    }
  });

  it('claims no audience until the permissions are there', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsData: undefined, isLoadingPermissions: true }),
    );
    renderDialog();
    expect(screen.getByRole('button', { name: 'com_ui_share_var' })).toHaveTextContent(/^$/);
  });

  it('lets nobody change or save anything before the members are there', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ isLoadingPermissions: true, isPublic: true }),
    );
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
    expect(screen.queryByTestId('public-toggle')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
  });

  it('lets a change to everyone’s access be saved once they are', () => {
    mockUseResourcePermissionState.mockReturnValue(baseState({ isPublic: true }));
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
    expect(screen.getByTestId('public-toggle')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
  });

  it('discards the draft through the shared close path', () => {
    const setIsPublic = jest.fn();
    const setPublicRole = jest.fn();
    mockUseResourcePermissionState.mockReturnValue(baseState({ setIsPublic, setPublicRole }));

    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(setIsPublic).toHaveBeenCalledWith(false);
    expect(setPublicRole).toHaveBeenCalledWith('viewer');
  });

  it.each([
    ['RESOURCE_PERMISSIONS_BUSY', 'com_ui_permissions_busy'],
    ['RESOURCE_PERMISSIONS_UNAVAILABLE', 'com_ui_permissions_unavailable'],
    ['PERMISSION_AUDIT_UNAVAILABLE', 'com_ui_permissions_audit_unavailable'],
    ['PRINCIPAL_PREPARATION_FAILED', 'com_ui_permissions_principal_preparation_failed'],
    ['DIRECTORY_VERIFICATION_UNAVAILABLE', 'com_ui_permissions_directory_verification_unavailable'],
    ['SOMETHING_ELSE', 'com_ui_permissions_failed_update'],
  ])('shows the localized message for the %s failure code on save', async (code, key) => {
    const diagnostic = 'Internal database or directory provider diagnostic';
    const mutateAsync = jest.fn().mockRejectedValue({
      message: diagnostic,
      response: { data: { code, message: diagnostic, details: diagnostic } },
    });
    const onGrantAccess = jest.fn();
    mockLocalize.mockImplementation((key) => (translationEn as Record<string, string>)[key] ?? key);
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        isPublic: true,
        currentIsPublic: false,
        updatePermissionsMutation: { isLoading: false, mutateAsync },
      }),
    );
    mockShowToast.mockClear();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    renderDialog(onGrantAccess);
    fireEvent.click(screen.getByRole('button', { name: /^Share \{\{0\}\}/ }));
    fireEvent.click(screen.getByRole('button', { name: translationEn.com_ui_save }));

    const message = (translationEn as Record<string, string>)[key];
    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith({ message, status: 'error' }));
    expect(message).toEqual(expect.any(String));
    expect(message).not.toContain(diagnostic);
    expect(mockLocalize).toHaveBeenCalledWith(key);
    expect(mockShowToast).toHaveBeenCalledTimes(1);
    expect(onGrantAccess).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: translationEn.com_ui_save })).toBeEnabled();
  });

  it('saves an empty list that needs no owner against its revision, and reads it again when refused', async () => {
    const ana = { type: 'user', id: 'ana', name: 'Ana', accessRoleId: 'manager' };
    const mutateAsync = jest.fn().mockRejectedValue(new Error('changed'));
    const onSaveSettled = jest.fn();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockUseResourcePermissionState.mockReturnValue(
      baseState({
        config: { ...config, ownerless: true, defaultOwnerRoleId: 'manager' },
        permissionsData: { principals: [ana], public: false, revision: 'm1' },
        currentShares: [ana],
        updatePermissionsMutation: { isLoading: false, mutateAsync },
      }),
    );

    render(
      <GenericGrantAccessDialog
        resourceDbId="workspace-1"
        resourceName="Engineering"
        resourceType={ResourceType.SLACK_BOT}
        onSaveSettled={onSaveSettled}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
    fireEvent.click(screen.getByRole('button', { name: 'remove Ana' }));
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_save' }));

    await waitFor(() => expect(onSaveSettled).toHaveBeenCalled());
    expect(mutateAsync.mock.calls[0][0].data).toEqual({
      updated: [],
      removed: [expect.objectContaining({ id: 'ana' })],
      revision: 'm1',
    });
    expect(mockRefetchPermissions).toHaveBeenCalled();
  });

  describe('an open dialog and a newer read', () => {
    const ana = { type: 'user', id: 'ana', name: 'Ana', accessRoleId: 'manager' };
    const ben = { type: 'user', id: 'ben', name: 'Ben', accessRoleId: 'manager' };
    const read = (overrides: Record<string, unknown>) =>
      mockUseResourcePermissionState.mockReturnValue(
        baseState({
          config: { ...config, ownerless: true, defaultOwnerRoleId: 'manager' },
          ...overrides,
        }),
      );
    const dialog = () => (
      <GenericGrantAccessDialog
        resourceDbId="workspace-1"
        resourceName="Engineering"
        resourceType={ResourceType.SLACK_BOT}
      />
    );

    it('keeps what the person changed and takes the rest from the newer list', () => {
      read({ permissionsData: { principals: [ana], public: false, revision: 'm1' } });
      const { rerender } = render(dialog());
      fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
      fireEvent.click(screen.getByRole('button', { name: 'remove Ana' }));

      read({ permissionsData: { principals: [ana, ben], public: false, revision: 'm2' } });
      rerender(dialog());

      expect(screen.queryByText('Ana')).not.toBeInTheDocument();
      expect(screen.getByText('Ben')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
    });

    it('saves nothing while reading it again failed, and keeps the change for the retry', () => {
      const list = { principals: [ana, ben], public: false, revision: 'm1' };
      read({ permissionsData: list });
      const { rerender } = render(dialog());
      fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
      fireEvent.click(screen.getByRole('button', { name: 'remove Ana' }));

      read({ permissionsData: list, permissionsError: new Error('boom') });
      rerender(dialog());

      expect(screen.getByRole('dialog')).toHaveTextContent('com_ui_permissions_failed_load');
      expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();

      read({ permissionsData: list });
      rerender(dialog());

      expect(screen.queryByText('Ana')).not.toBeInTheDocument();
      expect(screen.getByText('Ben')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
    });

    it('stays when the list cannot be read, and says so with a retry inside', () => {
      read({ permissionsData: undefined });
      const { rerender } = render(dialog());
      fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));

      read({ permissionsData: undefined, permissionsError: new Error('boom') });
      rerender(dialog());

      expect(screen.getByRole('dialog')).toHaveTextContent('com_ui_permissions_failed_load');
      expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      expect(mockRefetchPermissions).toHaveBeenCalled();
    });
  });
});
