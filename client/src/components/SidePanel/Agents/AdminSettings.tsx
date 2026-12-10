import { useToastContext } from '@librechat/client';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { PermissionConfig } from '~/components/ui';
import { AdminSettingsDialog, adminSaveErrorKey } from '~/components/ui';
import { useUpdateAgentPermissionsMutation } from '~/data-provider';
import { useLocalize } from '~/hooks';

const permissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_agents_allow_use' },
  { permission: Permissions.CREATE, labelKey: 'com_ui_agents_allow_create' },
];

const AdminSettings = ({ iconOnly = false }: { iconOnly?: boolean }) => {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  const mutation = useUpdateAgentPermissionsMutation({
    onSuccess: () => {
      showToast({ status: 'success', message: localize('com_ui_saved') });
    },
    onError: (error) => {
      showToast({ status: 'error', message: localize(adminSaveErrorKey(error)) });
    },
  });

  return (
    <AdminSettingsDialog
      permissionType={PermissionTypes.AGENTS}
      sectionKey="com_ui_agents"
      permissions={permissions}
      menuId="agent-role-dropdown"
      mutation={mutation}
      sharing="com_ui_agents_allow_share"
      iconOnly={iconOnly}
    />
  );
};

export default AdminSettings;
