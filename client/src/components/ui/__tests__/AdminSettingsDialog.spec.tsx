import React from 'react';
import { RecoilRoot } from 'recoil';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/extend-expect';
import { Permissions, PermissionTypes, dataService } from 'librechat-data-provider';
import type { TRole } from 'librechat-data-provider';
import type { PermissionConfig } from '../AdminSettingsDialog';
import AdminSettingsDialog from '../AdminSettingsDialog';
import { AuthContext } from '~/hooks/AuthContext';

/**
 * The dialog runs on the real role selector, role menu and translations. Only the role requests
 * are answered here; built-in roles' permissions come from the signed-in session, as in the app.
 */
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, listRoles: jest.fn(), getRole: jest.fn() },
  };
});

const mockMutate = jest.fn();

const permissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_memories_allow_use' },
  { permission: Permissions.CREATE, labelKey: 'com_ui_memories_allow_create' },
];

/** ADMIN keeps USE but not CREATE, so picking ADMIN visibly resets the form from that role. */
const roles = {
  USER: { name: 'USER', permissions: { MEMORIES: { USE: true, CREATE: true } } },
  ADMIN: { name: 'ADMIN', permissions: { MEMORIES: { USE: true, CREATE: false } } },
};

const renderDialog = async (
  Around: React.ComponentType<{ children: React.ReactNode }> = React.Fragment,
) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const auth = {
    user: { id: 'admin-id', role: 'ADMIN' },
    roles,
    isAuthenticated: true,
  } as unknown as React.ContextType<typeof AuthContext>;

  render(
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <AuthContext.Provider value={auth}>
          <Around>
            <AdminSettingsDialog
              permissionType={PermissionTypes.MEMORIES}
              sectionKey="com_ui_memories"
              permissions={permissions}
              menuId="memory-role-dropdown"
              mutation={{ mutate: mockMutate, isLoading: false }}
            />
          </Around>
        </AuthContext.Provider>
      </RecoilRoot>
    </QueryClientProvider>,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Admin Settings' }));
  });
};

/** Picks a role from the dialog's own menu, which starts on USER. */
const pickRole = async (role: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Role / }));
  });
  const menu = await screen.findByRole('menu');
  await act(async () => {
    fireEvent.click(within(menu).getByRole('menuitem', { name: role }));
  });
  expect(screen.getByRole('button', { name: `Role ${role}` })).toBeInTheDocument();
};

const toggle = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('switch', { name }));
  });
};

const save = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  });
};

describe('AdminSettingsDialog admin lockout guard', () => {
  beforeEach(() => {
    mockMutate.mockReset();
    jest.mocked(dataService.listRoles).mockResolvedValue({
      roles: [{ name: 'USER' }, { name: 'ADMIN' }],
      total: 2,
      limit: 50,
    });
  });

  it('loads the picked role and shows no warning while ADMIN keeps access', async () => {
    await renderDialog();
    expect(screen.getByRole('switch', { name: 'Allow creating Memories' })).toBeChecked();

    await pickRole('ADMIN');

    expect(screen.getByRole('switch', { name: 'Allow using Memories' })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Allow creating Memories' })).not.toBeChecked();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('warns inline and requires typing the role before revoking ADMIN access', async () => {
    await renderDialog();
    await pickRole('ADMIN');

    await toggle('Allow using Memories');
    expect(screen.getByRole('alert')).toHaveTextContent('turns off Memories for every admin');

    await save();
    expect(mockMutate).not.toHaveBeenCalled();

    const confirmDialog = screen.getByRole('alertdialog', {
      name: 'Turn off Memories for admins?',
    });
    const confirmButton = within(confirmDialog).getByRole('button', {
      name: 'Turn Off for Admins',
    });
    const input = within(confirmDialog).getByLabelText('Type ADMIN to confirm');
    expect(input).toHaveFocus();
    expect(confirmButton).toBeDisabled();

    fireEvent.change(input, { target: { value: 'admin' } });
    expect(confirmButton).toBeDisabled();

    fireEvent.change(input, { target: { value: 'ADMIN' } });
    expect(confirmButton).toBeEnabled();
    await act(async () => {
      fireEvent.click(confirmButton);
    });

    expect(mockMutate).toHaveBeenCalledWith({
      roleName: 'ADMIN',
      updates: { USE: false },
    });
  });

  it('saves nothing when the confirmation is cancelled', async () => {
    await renderDialog();
    await pickRole('ADMIN');

    await toggle('Allow using Memories');
    await save();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    });

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('saves other ADMIN permission changes without the typed confirmation', async () => {
    await renderDialog();
    await pickRole('ADMIN');

    await toggle('Allow creating Memories');
    await save();

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mockMutate).toHaveBeenCalledWith({
      roleName: 'ADMIN',
      updates: { CREATE: true },
    });
  });

  it('keeps both of its submits from a form around the trigger', async () => {
    const submitOutside = jest.fn();
    await renderDialog(({ children }) => <form onSubmit={submitOutside}>{children}</form>);

    await toggle('Allow creating Memories');
    await save();
    expect(mockMutate).toHaveBeenLastCalledWith({ roleName: 'USER', updates: { CREATE: false } });

    await pickRole('ADMIN');
    await toggle('Allow using Memories');
    await save();
    fireEvent.change(screen.getByLabelText('Type ADMIN to confirm'), {
      target: { value: 'ADMIN' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Turn Off for Admins' }));
    });
    expect(mockMutate).toHaveBeenLastCalledWith({ roleName: 'ADMIN', updates: { USE: false } });

    expect(submitOutside).not.toHaveBeenCalled();
  });

  it('saves a USE change for other roles without the typed confirmation', async () => {
    await renderDialog();

    await toggle('Allow using Memories');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await save();

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mockMutate).toHaveBeenCalledWith({
      roleName: 'USER',
      updates: { USE: false },
    });
  });
});

describe('AdminSettingsDialog sharing section', () => {
  const agentPermissions: PermissionConfig[] = [
    { permission: Permissions.USE, labelKey: 'com_ui_agents_allow_use' },
    { permission: Permissions.CREATE, labelKey: 'com_ui_agents_allow_create' },
  ];

  const sharingRoles = (picker: Record<string, boolean>) => ({
    USER: {
      name: 'USER',
      permissions: {
        AGENTS: { USE: true, CREATE: true, SHARE: true, SHARE_GROUPS: true, SHARE_PUBLIC: true },
        PEOPLE_PICKER: picker,
      },
    },
  });

  const renderSharing = async (picker: Record<string, boolean>) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const auth = {
      user: { id: 'admin-id', role: 'ADMIN' },
      roles: sharingRoles(picker),
      isAuthenticated: true,
    } as unknown as React.ContextType<typeof AuthContext>;
    render(
      <QueryClientProvider client={client}>
        <RecoilRoot>
          <AuthContext.Provider value={auth}>
            <AdminSettingsDialog
              permissionType={PermissionTypes.AGENTS}
              sectionKey="com_ui_agents"
              permissions={agentPermissions}
              menuId="agent-role-dropdown"
              sharing
              mutation={{ mutate: mockMutate, isLoading: false }}
            />
          </AuthContext.Provider>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Admin Settings' }));
    });
  };

  beforeEach(() => {
    mockMutate.mockReset();
    jest.mocked(dataService.listRoles).mockResolvedValue({
      roles: [{ name: 'USER' }, { name: 'ADMIN' }],
      total: 2,
      limit: 50,
    });
  });

  it('clears every scope in the saved payload when the master switch is turned off', async () => {
    await renderSharing({ VIEW_USERS: true, VIEW_GROUPS: true, VIEW_ROLES: true });

    await toggle('Allow sharing');
    await save();

    expect(mockMutate).toHaveBeenCalledWith({
      roleName: 'USER',
      updates: expect.objectContaining({ SHARE: false, SHARE_GROUPS: false, SHARE_PUBLIC: false }),
    });
  });

  it('shows a custom role with nothing stored as off and saves only the changed switches', async () => {
    jest.mocked(dataService.listRoles).mockResolvedValue({
      roles: [{ name: 'USER' }, { name: 'ADMIN' }, { name: 'Editors' }],
      total: 3,
      limit: 50,
    });
    jest
      .mocked(dataService.getRole)
      .mockResolvedValue({ name: 'Editors', permissions: {} } as unknown as TRole);
    await renderSharing({ VIEW_USERS: true, VIEW_GROUPS: true, VIEW_ROLES: true });
    expect(screen.getByRole('switch', { name: 'Allow using Agents' })).toBeChecked();

    await pickRole('Editors');
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Allow using Agents' })).not.toBeChecked(),
    );
    expect(screen.getByRole('switch', { name: 'Allow creating Agents' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'Allow sharing' })).not.toBeChecked();

    await toggle('Allow using Agents');
    await save();
    expect(mockMutate).toHaveBeenLastCalledWith({ roleName: 'Editors', updates: { USE: true } });

    await toggle('Allow sharing');
    await save();
    expect(mockMutate).toHaveBeenLastCalledWith({
      roleName: 'Editors',
      updates: { USE: true, SHARE: true, SHARE_GROUPS: false },
    });
  });
});
