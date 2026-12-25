import { ShieldEllipsis } from 'lucide-react';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import { Button, TooltipAnchor, useToastContext } from '@librechat/client';
import type { PermissionConfig } from '~/components/ui';
import { useUpdateMarketplacePermissionsMutation } from '~/data-provider';
import { useWorkspace } from '~/components/Workspace/presentation';
import { AdminSettingsDialog } from '~/components/ui';
import { useLocalize } from '~/hooks';

const permissions: PermissionConfig[] = [
  { permission: Permissions.USE, labelKey: 'com_ui_marketplace_allow_use' },
  { permission: Permissions.PUBLISH, labelKey: 'com_ui_marketplace_allow_publish' },
];

const MarketplaceAdminSettings = () => {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { showToast } = useToastContext();

  const mutation = useUpdateMarketplacePermissionsMutation({
    onSuccess: () => {
      showToast({ status: 'success', message: localize('com_ui_saved') });
    },
    onError: () => {
      showToast({ status: 'error', message: localize('com_ui_error_save_admin_settings') });
    },
  });

  /* `outline` matches the search field it sits beside — same border token, same
     radius — and `size-9` keeps the two controls the same height. */
  const trigger = (
    <TooltipAnchor
      description={localize('com_ui_admin_settings')}
      render={
        <Button
          size="icon-sm"
          variant="outline"
          className="size-9 shrink-0 transition-none"
          aria-label={localize('com_ui_admin_settings')}
        >
          <ShieldEllipsis className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );

  return (
    <AdminSettingsDialog
      permissionType={PermissionTypes.MARKETPLACE}
      sectionKey="com_ui_marketplace"
      permissions={permissions}
      menuId="marketplace-role-dropdown"
      mutation={mutation}
      iconOnly
      /* In a page's header it is the same button as on the other pages. */
      trigger={workspace ? undefined : trigger}
    />
  );
};

export default MarketplaceAdminSettings;
