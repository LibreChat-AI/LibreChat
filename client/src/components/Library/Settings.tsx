import { useToastContext } from '@librechat/client';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { PermissionConfig } from '~/components/ui';
import { useUpdateArtifactLibraryPermissionsMutation } from '~/data-provider';
import { AdminSettingsDialog, adminSaveErrorKey } from '~/components/ui';
import { useLocalize } from '~/hooks';

const permissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_library_allow_use' },
  { permission: Permissions.CREATE, labelKey: 'com_ui_library_allow_create' },
];

/** The role editor for the library's permissions, for admins. */
export default function Settings() {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const mutation = useUpdateArtifactLibraryPermissionsMutation({
    onSuccess: () => showToast({ status: 'success', message: localize('com_ui_saved') }),
    onError: (error) => showToast({ status: 'error', message: localize(adminSaveErrorKey(error)) }),
  });

  return (
    <AdminSettingsDialog
      permissionType={PermissionTypes.ARTIFACT_LIBRARY}
      sectionKey="com_ui_library"
      permissions={permissions}
      menuId="artifact-library-role-dropdown"
      mutation={mutation}
    />
  );
}
