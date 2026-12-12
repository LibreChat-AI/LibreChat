import { Library } from 'lucide-react';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { PageLinkProps } from '~/components/Nav/PageLink';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import PageLink from '~/components/Nav/PageLink';
import { useLocalize } from '~/hooks';

/** The artifact library's sidebar entry, shown to roles that may use the library. */
export default function Entry(props: PageLinkProps) {
  const localize = useLocalize();
  const canUse = useHasAccess({
    permissionType: PermissionTypes.ARTIFACT_LIBRARY,
    permission: Permissions.USE,
  });

  if (!canUse) {
    return null;
  }

  return (
    <PageLink
      {...props}
      to="/artifacts"
      icon={Library}
      label={localize('com_ui_library')}
      testId="nav-artifact-library-button"
    />
  );
}
