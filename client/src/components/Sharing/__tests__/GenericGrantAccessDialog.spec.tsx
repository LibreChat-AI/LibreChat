import React from 'react';
import { PrincipalType, ResourceType } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import type * as PeoplePicker from '../PeoplePicker';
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
    roleAction,
  }: React.ComponentProps<typeof PeoplePicker.SelectedPrincipalsList>) => (
    <ul data-testid="principals-list">
      {principles.map((principal) => {
        const action = roleAction?.(principal);
        return (
          <li key={principal.name}>
            {principal.name}
            {action && (
              <button
                disabled={action.disabled}
                title={action.description}
                onClick={() => action.onClick({ current: null })}
              >{`${action.label} ${principal.name}`}</button>
            )}
            <button onClick={() => onRemoveHandler(principal.id ?? '')}>
              {`remove ${principal.name}`}
            </button>
          </li>
        );
      })}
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

    const retry = screen.getByRole('button', { name: /com_ui_permissions_failed_load/ });
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute('aria-busy', 'true');
    expect(container.querySelector('.spinner')).toBeInTheDocument();
  });

  it('keeps custom triggers lazy and shows permissions load errors inside the dialog instead of duplicating Retry buttons', () => {
    mockLocalize.mockImplementation((key: string, values?: Record<string, string>) =>
      values?.['0'] ? `${key}:${values['0']}` : key,
    );
    let remoteState = baseState({
      permissionsError: new Error('boom'),
      permissionsData: undefined,
    });
    mockUseResourcePermissionState.mockImplementation((type: ResourceType) =>
      type === ResourceType.REMOTE_AGENT
        ? remoteState
        : baseState({ permissionsError: new Error('boom'), permissionsData: undefined }),
    );
    const pair = () => (
      <>
        <GenericGrantAccessDialog
          resourceDbId="agent-db-1"
          resourceId="agent-1"
          resourceName="Packing Helper"
          resourceType={ResourceType.AGENT}
        />
        <GenericGrantAccessDialog
          resourceDbId="agent-db-1"
          resourceId="agent-1"
          resourceName="Packing Helper"
          resourceType={ResourceType.REMOTE_AGENT}
        >
          <button type="button" aria-label="API Access">
            {'API Access'}
          </button>
        </GenericGrantAccessDialog>
      </>
    );

    const view = render(pair());
    const remoteCall = mockUseResourcePermissionState.mock.calls.find(
      ([type]) => type === ResourceType.REMOTE_AGENT,
    );
    expect(remoteCall?.[3]).toBe(false);
    expect(screen.getAllByRole('button', { name: /com_ui_permissions_failed_load/ })).toHaveLength(
      1,
    );
    expect(screen.getByRole('button', { name: /Share Agent/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'API Access' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchPermissions).toHaveBeenCalled();

    remoteState = baseState({
      permissionsError: new Error('still failing'),
      permissionsData: undefined,
      isFetchingPermissions: true,
    });
    view.rerender(pair());
    const busyRetry = screen.getByRole('button', { busy: true });
    expect(busyRetry).toHaveAttribute('aria-disabled', 'true');

    remoteState = baseState({
      permissionsError: new Error('still failing'),
      permissionsData: undefined,
      isFetchingPermissions: false,
    });
    view.rerender(pair());
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeEnabled();

    remoteState = baseState();
    view.rerender(pair());
    expect(screen.getByTestId('unified-people-search')).toBeInTheDocument();
  });

  it('does not render a stray Retry button for a closed controlled dialog and keeps an open one mounted on error', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsError: new Error('boom'), permissionsData: undefined }),
    );

    const view = render(
      <GenericGrantAccessDialog
        open={false}
        onOpenChange={jest.fn()}
        resourceDbId="agent-db-1"
        resourceName="Packing Helper"
        resourceType={ResourceType.REMOTE_AGENT}
      />,
    );
    expect(mockUseResourcePermissionState.mock.lastCall?.[3]).toBe(false);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();

    view.rerender(
      <GenericGrantAccessDialog
        open={true}
        onOpenChange={jest.fn()}
        resourceDbId="agent-db-1"
        resourceName="Packing Helper"
        resourceType={ResourceType.REMOTE_AGENT}
      />,
    );
    expect(mockUseResourcePermissionState.mock.lastCall?.[3]).toBe(true);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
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
});

describe('GenericGrantAccessDialog - another owner', () => {
  const people = [
    { type: PrincipalType.USER, id: 'milo', name: 'Milo', accessRoleId: 'viewer' },
    { type: PrincipalType.USER, id: 'olga', name: 'Olga', accessRoleId: 'owner' },
    { type: PrincipalType.GROUP, id: 'team', name: 'Team', accessRoleId: 'viewer' },
  ];
  const open = (onMakeOwner?: jest.Mock) => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ currentShares: people, permissionsData: { principals: people, public: false } }),
    );
    render(
      <GenericGrantAccessDialog
        resourceDbId="project-1"
        resourceName="Alpha"
        resourceType={ResourceType.PROJECT}
        onMakeOwner={onMakeOwner}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_share_var/ }));
  };
  const offers = () => screen.queryAllByRole('button', { name: /^com_ui_project_make_owner/ });

  beforeEach(() => {
    mockLocalize.mockImplementation((key: string) => key);
    mockUseAuthContext.mockReturnValue({ user: { id: 'olga', role: 'USER' } });
    mockUseShareScopes.mockImplementation(allScopes);
  });

  it('is offered for people it is shared with, not for a group or the owner', () => {
    const onMakeOwner = jest.fn();
    open(onMakeOwner);
    expect(offers().map(({ textContent }) => textContent)).toEqual([
      'com_ui_project_make_owner Milo',
    ]);
    fireEvent.click(offers()[0]);
    expect(onMakeOwner).toHaveBeenCalledWith(expect.objectContaining({ id: 'milo' }), {
      current: null,
    });
  });

  it('waits until other changes are saved', () => {
    open(jest.fn());
    fireEvent.click(screen.getByRole('button', { name: 'remove Team' }));
    expect(offers()[0]).toBeDisabled();
    expect(offers()[0]).toHaveAttribute('title', 'com_ui_project_owner_save_first');
  });

  it('is not offered where a resource has no single owner', () => {
    open();
    expect(offers()).toEqual([]);
  });
});
