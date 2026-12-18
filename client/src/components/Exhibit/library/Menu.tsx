import { useEffect, useId, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import { Button, DropdownPopup, useToastContext } from '@librechat/client';
import {
  Link,
  Trash2,
  Share2,
  Pencil,
  Archive,
  Unlink,
  Ellipsis,
  ArchiveRestore,
} from 'lucide-react';
import type { TArtifact } from 'librechat-data-provider';
import type { ButtonHTMLAttributes } from 'react';
import type { MenuItemProps } from '~/common';
import { useArchiveArtifactMutation } from '~/data-provider/Exhibits';
import useCopyToClipboard from '~/hooks/Messages/useCopyToClipboard';
import useShareScopes from '~/hooks/Sharing/useShareScopes';
import { usePublicLinksOffered } from '../public/offer';
import useLocalize from '~/hooks/useLocalize';
import { artifactUrl } from '../links';

export type Dialog = 'edit' | 'share' | 'delete' | 'unlink';

/**
 * What a person can do with an artifact without opening it. The server decides about each of them
 * again; here it only keeps the ones away that it would refuse.
 */
export default function Menu({
  artifact,
  listed = false,
  managed = false,
  isAsking,
  onAsk,
}: {
  artifact: TArtifact;
  /** In the library. The page of an artifact has the link and sharing next to this menu. */
  listed?: boolean;
  /** For someone who manages artifacts without having been given this one. */
  managed?: boolean;
  /** One of its dialogs is open. The caller has them: a row of a list can be replaced meanwhile. */
  isAsking: boolean;
  onAsk: (artifact: TArtifact, dialog: Dialog, trigger: HTMLButtonElement | null) => void;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const { showToast } = useToastContext();
  const trigger = useRef<HTMLButtonElement>(null);
  const [isOpen, setOpen] = useState(false);
  const { canShare } = useShareScopes(ResourceType.ARTIFACT);
  const { title, artifactId, permissions } = artifact;
  const archiving = useArchiveArtifactMutation(artifactId);
  const copy = useCopyToClipboard({ text: artifactUrl(artifactId) });
  const isArchived = artifact.archivedAt != null;
  const can = (bit: PermissionBits): boolean => (permissions & bit) !== 0;
  const mayRemove = managed || artifact.managed === true || can(PermissionBits.DELETE);
  /** Whoever may share it ends the link in the share dialog. A manager who may not has this. */
  const mayUnlink =
    usePublicLinksOffered() && (managed || artifact.managed === true) && !can(PermissionBits.SHARE);

  /** The menu stays below its dialog, so that the focus has a place to return to. */
  const asks = (next: Dialog): Partial<MenuItemProps> => ({
    hideOnClick: false,
    ariaHasPopup: 'dialog',
    onClick: () => onAsk(artifact, next, trigger.current),
    render: (props: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props} />,
  });
  useEffect(() => {
    if (!isAsking) {
      setOpen(false);
    }
  }, [isAsking]);

  const archive = async () => {
    try {
      await archiving.mutateAsync(!isArchived);
      showToast({
        status: 'success',
        message: localize(isArchived ? 'com_ui_exhibit_unarchived' : 'com_ui_exhibit_archived', {
          0: title,
        }),
      });
    } catch {
      showToast({ status: 'error', message: localize('com_ui_exhibit_archive_error') });
    }
  };

  const items: MenuItemProps[] = [
    {
      show: listed && can(PermissionBits.VIEW),
      label: localize('com_ui_copy_link'),
      icon: <Link aria-hidden="true" />,
      onClick: () => {
        if (copy(() => undefined)) {
          showToast({ status: 'success', message: localize('com_ui_exhibit_link_copied') });
        }
      },
    },
    {
      show: listed && canShare && can(PermissionBits.SHARE),
      label: localize('com_ui_share'),
      icon: <Share2 aria-hidden="true" />,
      ...asks('share'),
    },
    {
      show: can(PermissionBits.EDIT),
      label: localize('com_ui_exhibit_edit'),
      icon: <Pencil aria-hidden="true" />,
      ...asks('edit'),
    },
    {
      show: mayRemove,
      disabled: archiving.isLoading,
      label: localize(isArchived ? 'com_ui_unarchive' : 'com_ui_archive'),
      icon: isArchived ? <ArchiveRestore aria-hidden="true" /> : <Archive aria-hidden="true" />,
      onClick: () => void archive(),
    },
    {
      show: mayUnlink,
      label: localize('com_ui_exhibit_public_withdraw'),
      icon: <Unlink aria-hidden="true" />,
      ...asks('unlink'),
    },
    {
      show: mayRemove,
      label: localize('com_ui_delete'),
      icon: <Trash2 className="text-text-destructive" aria-hidden="true" />,
      ...asks('delete'),
    },
  ];
  if (!items.some(({ show }) => show)) {
    return null;
  }

  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      items={items}
      menuId={menuId}
      isOpen={isOpen}
      setIsOpen={setOpen}
      trigger={
        <Ariakit.MenuButton
          ref={trigger}
          data-open={isOpen ? '' : undefined}
          aria-label={localize('com_ui_exhibit_options', { 0: title })}
          render={
            listed ? (
              <Button type="button" variant="row-action-reveal" size="icon-button-sm" />
            ) : (
              <Button type="button" variant="ghost" size="icon" className="size-9" />
            )
          }
        >
          <Ellipsis className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
    />
  );
}
