import { ShieldEllipsis } from 'lucide-react';
import { Button, useToastContext } from '@librechat/client';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { PermissionConfig } from '~/components/ui';
import { useUpdateRemoteAgentsPermissionsMutation } from '~/data-provider';
import { AdminSettingsDialog, adminSaveErrorKey } from '~/components/ui';
import { useLocalize } from '~/hooks';

const remoteAgentsPermissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_remote_agents_allow_use' },
  { permission: Permissions.CREATE, labelKey: 'com_ui_remote_agents_allow_create' },
];

export default function Admin() {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  const mutation = useUpdateRemoteAgentsPermissionsMutation({
    onSuccess: () => {
      showToast({ status: 'success', message: localize('com_ui_saved') });
    },
    onError: (error) => {
      showToast({ status: 'error', message: localize(adminSaveErrorKey(error)) });
    },
  });

  const trigger = (
    <Button
      variant="outline"
      size="sm"
      className="h-auto min-h-9 max-w-full text-center whitespace-normal"
    >
      <ShieldEllipsis className="size-theme-icon shrink-0" aria-hidden="true" />
      <span className="py-1.5">{localize('com_ui_admin_panel')}</span>
    </Button>
  );

  return (
    <AdminSettingsDialog
      permissionType={PermissionTypes.REMOTE_AGENTS}
      sectionKey="com_ui_remote_agents"
      permissions={remoteAgentsPermissions}
      menuId="remote-agents-role-dropdown"
      mutation={mutation}
      sharing="com_ui_remote_agents_allow_share"
      trigger={trigger}
    />
  );
}
