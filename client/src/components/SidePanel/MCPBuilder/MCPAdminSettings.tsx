import { useToastContext } from '@librechat/client';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { PermissionConfig } from '~/components/ui';
import { useUpdateMCPServersPermissionsMutation } from '~/data-provider';
import { AdminSettingsDialog, adminSaveErrorKey } from '~/components/ui';
import { useLocalize } from '~/hooks';

const permissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_mcp_servers_allow_use' },
  { permission: Permissions.CREATE, labelKey: 'com_ui_mcp_servers_allow_create' },
  {
    permission: Permissions.CONFIGURE_OBO,
    labelKey: 'com_ui_mcp_servers_allow_configure_obo',
  },
];

const MCPAdminSettings = ({ iconOnly = false }: { iconOnly?: boolean }) => {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  const mutation = useUpdateMCPServersPermissionsMutation({
    onSuccess: () => {
      showToast({ status: 'success', message: localize('com_ui_saved') });
    },
    onError: (error) => {
      showToast({ status: 'error', message: localize(adminSaveErrorKey(error)) });
    },
  });

  return (
    <AdminSettingsDialog
      permissionType={PermissionTypes.MCP_SERVERS}
      sectionKey="com_ui_mcp_servers"
      permissions={permissions}
      menuId="mcp-role-dropdown"
      mutation={mutation}
      sharing="com_ui_mcp_servers_allow_share"
      iconOnly={iconOnly}
    />
  );
};

export default MCPAdminSettings;
