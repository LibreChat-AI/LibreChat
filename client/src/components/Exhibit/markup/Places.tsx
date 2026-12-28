import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown } from 'lucide-react';
import { Button, DropdownPopup } from '@librechat/client';
import type { MenuItemProps } from '~/common/menus';
import type { Place } from './page';
import useLocalize from '~/hooks/useLocalize';

/** Adds a note to a place that the page names, for whoever does not draw. */
export default function Places({
  find,
  onAll,
  onPlace,
}: {
  find: () => Promise<Place[]>;
  onAll: () => void;
  onPlace: (index: number) => void;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [isOpen, setOpen] = useState(false);
  const [places, setPlaces] = useState<Place[]>([]);
  const items: MenuItemProps[] = [
    { label: localize('com_ui_exhibit_mark_all'), onClick: onAll },
    ...places.map(({ index, label }) => ({ label, onClick: () => onPlace(index) })),
  ];
  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      items={items}
      menuId={menuId}
      isOpen={isOpen}
      placement="top-start"
      setIsOpen={(next) => {
        setOpen(next);
        if (next) {
          /** Each time: the page may have changed. */
          void find().then(setPlaces);
        }
      }}
      trigger={
        <Ariakit.MenuButton render={<Button type="button" variant="ghost" size="sm" />}>
          {localize('com_ui_exhibit_mark_place')}
          <ChevronDown className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
    />
  );
}
