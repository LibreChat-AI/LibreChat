import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Check, ChevronDown } from 'lucide-react';
import { Button, DropdownPopup } from '@librechat/client';
import type { MenuItemProps } from '~/common/menus';
import { useArtifactVersionsQuery } from '~/data-provider/Exhibits';
import useLocalize from '~/hooks/useLocalize';

/** The version that is shown, and the others to choose from. */
export default function Versions({
  artifactId,
  version,
  onShow,
}: {
  artifactId: string;
  version: number;
  /** `newest` is the newest version in the list. */
  onShow: (version: number, newest?: number) => void;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [isOpen, setOpen] = useState(false);
  const { data, isError, isFetching, hasNextPage, refetch, fetchNextPage } =
    useArtifactVersionsQuery(artifactId, isOpen);

  const newest = data?.pages[0]?.data[0]?.number;
  const items: MenuItemProps[] = (data?.pages ?? []).flatMap((page) =>
    page.data.map(({ number, label, createdAt }) => ({
      id: `${menuId}-${number}`,
      ariaRole: 'menuitemradio' as const,
      ariaChecked: number === version,
      /** Empty where there is no mark, so that all texts start at the same place. */
      icon: number === version ? <Check /> : <span />,
      label: [
        localize('com_ui_exhibit_version', { 0: number }),
        label,
        new Date(createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
      ]
        .filter(Boolean)
        .join(' · '),
      onClick: () => onShow(number, newest),
    })),
  );
  /** One last row for what is not listed yet: it loads, failed, or is there to be asked for. */
  if (isFetching) {
    items.push({
      label: localize('com_ui_exhibit_versions_loading'),
      disabled: true,
      className: 'aria-disabled:opacity-100',
    });
  } else if (isError) {
    items.push({
      label: localize('com_ui_exhibit_versions_error'),
      hideOnClick: false,
      /** Also when it was an older page that failed: the row that loads it is then back. */
      onClick: () => void refetch(),
    });
  } else if (hasNextPage) {
    items.push({
      label: localize('com_ui_exhibit_versions_more'),
      hideOnClick: false,
      onClick: () => void fetchNextPage(),
    });
  }

  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      items={items}
      menuId={menuId}
      minWidth="20rem"
      isOpen={isOpen}
      setIsOpen={setOpen}
      trigger={
        <Ariakit.MenuButton render={<Button type="button" variant="ghost" size="sm" />}>
          {localize('com_ui_exhibit_version', { 0: version })}
          <ChevronDown className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
    />
  );
}
