import { useToastContext } from '@librechat/client';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { PermissionConfig } from '~/components/ui';
import { useUpdatePromptPermissionsMutation } from '~/data-provider';
import { AdminSettingsDialog, adminSaveErrorKey } from '~/components/ui';
import { useLocalize } from '~/hooks';

const permissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_prompts_allow_use' },
  { permission: Permissions.CREATE, labelKey: 'com_ui_prompts_allow_create' },
];

const AdminSettings = ({ iconOnly = false }: { iconOnly?: boolean }) => {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  const mutation = useUpdatePromptPermissionsMutation({
    onSuccess: () => {
      showToast({ status: 'success', message: localize('com_ui_saved') });
    },
    onError: (error) => {
      showToast({ status: 'error', message: localize(adminSaveErrorKey(error)) });
    },
  });

  return (
    <AdminSettingsDialog
      permissionType={PermissionTypes.PROMPTS}
      sectionKey="com_ui_prompts"
      permissions={permissions}
      menuId="prompt-role-dropdown"
      mutation={mutation}
      sharing="com_ui_prompts_allow_share"
      iconOnly={iconOnly}
    />
  );
};

export default AdminSettings;
