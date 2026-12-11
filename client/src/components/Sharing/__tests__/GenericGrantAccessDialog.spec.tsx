import React from 'react';
import { ResourceType } from 'librechat-data-provider';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import GenericGrantAccessDialog from '../GenericGrantAccessDialog';
import translationEn from '~/locales/en/translation.json';

const mockTrack = jest.fn();
const mockShowToast = jest.fn();

jest.mock('~/Providers/TrackingContext', () => ({ useProductTracking: () => mockTrack }));
const mockLocalize = jest.fn((key: string) => key);
const mockRefetchPermissions = jest.fn();
const mockUseResourcePermissionState = jest.fn();
const mockUseAuthContext = jest.fn(() => ({ user: { role: 'ADMIN' } }));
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
  useResourcePermissionState: () => mockUseResourcePermissionState(),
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
  SelectedPrincipalsList: () => <div data-testid="principals-list" />,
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
    mockTrack.mockReset();
    mockLocalize.mockReset().mockImplementation((key: string) => key);
    mockUseResourcePermissionState.mockReset();
    mockRefetchPermissions.mockReset();
    mockUseAuthContext.mockReturnValue({ user: { role: 'ADMIN' } });
    mockUseShareScopes.mockImplementation(allScopes);
  });

  it.each([ResourceType.SKILL, ResourceType.PROMPTGROUP])(
    'records a visible share dialog open for %s with the object database id',
    (resourceType) => {
      mockUseResourcePermissionState.mockReturnValue(baseState());
      render(
        <GenericGrantAccessDialog
          resourceDbId="object-id"
          resourceName="Private title"
          resourceType={resourceType}
        />,
      );
      expect(mockTrack).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_share_var' }));
      expect(mockTrack).toHaveBeenCalledTimes(1);
      expect(mockTrack).toHaveBeenCalledWith(
        resourceType === ResourceType.SKILL
          ? {
              name: 'librechat.skills.sharing.opened',
              feature: 'skills',
              skillId: 'object-id',
            }
          : {
              name: 'librechat.prompts.sharing.opened',
              feature: 'prompts',
              groupId: 'object-id',
            },
      );
    },
  );

  it('renders a compact alert button (not the share trigger, not raw text) when permissions fail to load', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsError: new Error('boom'), permissionsData: undefined }),
    );

    const { container } = renderDialog();

    expect(
      screen.getByRole('button', { name: 'com_ui_permissions_failed_load' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_share_var' })).not.toBeInTheDocument();
    expect(container.querySelector('.spinner')).not.toBeInTheDocument();
  });

  it('retries the permissions fetch when the alert button is clicked', () => {
    mockUseResourcePermissionState.mockReturnValue(
      baseState({ permissionsError: new Error('boom'), permissionsData: undefined }),
    );

    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_permissions_failed_load' }));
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
      screen.getByRole('button', { name: 'com_ui_permissions_failed_load' }),
    ).toBeInTheDocument();
    expect(container.querySelector('.spinner')).toBeInTheDocument();
  });

  it('renders the normal share trigger and dialog body when permissions load successfully', () => {
    mockUseResourcePermissionState.mockReturnValue(baseState());

    renderDialog();

    expect(
      screen.queryByRole('button', { name: 'com_ui_permissions_failed_load' }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_share_var' }));
    const dialog = screen.getByRole('dialog');

    expect(dialog).toHaveClass('max-w-5xl', 'overflow-visible', 'p-0');
    expect(
      screen.getByRole('heading', { level: 3, name: 'com_ui_user_group_permissions' }),
    ).toBeInTheDocument();
    expect(screen.getByText('com_ui_share_access_description')).toHaveClass('sr-only');
    expect(screen.getByTestId('unified-people-search').closest('section')).toHaveClass('w-full');
    expect(screen.getByTestId('public-toggle').parentElement).not.toHaveClass('border-t');
    expect(dialog.firstElementChild).not.toHaveClass('border-b');
    expect(dialog.firstElementChild).toHaveClass('pe-14');
    expect(dialog.firstElementChild).not.toHaveClass('sm:px-6');
    const saveButton = screen.getByRole('button', { name: 'com_ui_save' });
    const footerShell = saveButton.parentElement?.parentElement;
    expect(footerShell).toHaveClass('bg-surface-dialog', 'border-t', 'border-border-light');
    expect(dialog.querySelectorAll('[title]')).toHaveLength(0);
    expect(saveButton).toHaveClass('sm:w-auto');
    expect(saveButton).not.toHaveClass('min-w-[8.75rem]');
    expect(screen.queryByRole('button', { name: 'com_ui_cancel' })).not.toBeInTheDocument();
  });

  it('lets an admin manage agent principals without people picker or public sharing permissions', () => {
    mockUseResourcePermissionState.mockReturnValue(baseState());
    mockUseShareScopes.mockReturnValue({ ...allScopes(), types: [], everyone: false });

    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_share_var' }));

    expect(screen.getByTestId('unified-people-search')).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 3, name: 'com_ui_user_group_permissions' }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('public-toggle')).not.toBeInTheDocument();
  });

  it('explains that people sharing is off and offers only the everyone toggle', () => {
    mockUseAuthContext.mockReturnValue({ user: { role: 'USER' } });
    mockUseResourcePermissionState.mockReturnValue(baseState());
    mockUseShareScopes.mockReturnValue({ ...allScopes(), types: [], filter: [] as never });

    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_share_var' }));

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_share_people_disabled');
    expect(screen.getByTestId('public-toggle')).toBeInTheDocument();
    expect(screen.queryByTestId('unified-people-search')).not.toBeInTheDocument();
  });

  it('discards the draft through the shared close path', () => {
    const setIsPublic = jest.fn();
    const setPublicRole = jest.fn();
    mockUseResourcePermissionState.mockReturnValue(baseState({ setIsPublic, setPublicRole }));

    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_share_var' }));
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
    fireEvent.click(screen.getByRole('button', { name: translationEn.com_ui_share_var }));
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
