import { useRef, useState } from 'react';
import { Store } from 'lucide-react';
import { PermissionBits } from 'librechat-data-provider';
import type { ListingKind } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import { useLocalize, useResourcePermissions } from '~/hooks';
import { PUBLISH_SOURCE, usePublishAccess } from './access';
import PublishDialog from './PublishDialog';

/**
 * The "Publish to marketplace" menu item of a resource and the dialog it opens. The item is
 * `null` where Marketplace v2 is off, the role may not publish, or the caller cannot share the
 * source, so a menu can spread it in
 * without checking. Render `dialog` beside the menu, not inside it.
 */
export default function usePublishEntry({
  kind,
  sourceId,
  name,
  summary,
}: {
  kind: ListingKind;
  sourceId?: string;
  name: string;
  summary?: string;
}): { item: MenuItemProps | null; dialog: React.ReactNode } {
  const localize = useLocalize();
  const { canPublish } = usePublishAccess(kind);
  const { hasPermission } = useResourcePermissions(
    PUBLISH_SOURCE[kind],
    canPublish ? (sourceId ?? '') : '',
  );
  const [open, setOpen] = useState(false);
  const itemRef = useRef<HTMLButtonElement>(null);
  if (!canPublish || !sourceId || !hasPermission(PermissionBits.SHARE)) {
    return { item: null, dialog: null };
  }
  return {
    item: {
      label: localize('com_marketplace_publish'),
      icon: <Store className="icon-sm text-text-primary me-2" aria-hidden="true" />,
      /** Opens a dialog, so the menu stays mounted and hands it this item to return focus to. */
      hideOnClick: false,
      ref: itemRef,
      onClick: () => setOpen(true),
    },
    dialog: (
      <PublishDialog
        kind={kind}
        sourceId={sourceId}
        name={name}
        summary={summary}
        open={open}
        onOpenChange={setOpen}
        triggerRef={itemRef}
      />
    ),
  };
}
