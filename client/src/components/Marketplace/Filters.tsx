import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { LISTING_SORTS } from 'librechat-data-provider';
import { Button, DropdownPopup } from '@librechat/client';
import {
  Tag,
  Eye,
  Check,
  Clock,
  Users,
  RotateCcw,
  UserRound,
  ListFilter,
  TrendingUp,
} from 'lucide-react';
import type { ListingSort } from 'librechat-data-provider';
import type { MenuItemProps } from '~/common/menus';
import { useLocalize } from '~/hooks';

/** The "All categories" choice: a category filter that is not set. */
export const ALL = '__all__';

type Changes = Record<string, string | undefined>;

const SORT_ICONS: Record<ListingSort, React.ReactNode> = {
  newest: <Clock />,
  popular: <TrendingUp />,
};

/**
 * Every browse filter but the kind and the search, behind one button: the order, the owner and
 * sharing scopes, and the category. Each pick writes the same URL parameter the page reads.
 */
export default function Filters({
  sort,
  mine,
  shared,
  category,
  categories,
  update,
}: {
  sort: ListingSort;
  mine: boolean;
  shared: boolean;
  category?: string;
  categories: string[];
  update: (changes: Changes) => void;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  /** Mine has its own order, so a sort is neither offered nor counted there. */
  const active =
    (sort !== 'newest' && !mine ? 1 : 0) + (mine ? 1 : 0) + (shared ? 1 : 0) + (category ? 1 : 0);

  const sortItems = LISTING_SORTS.filter((value) => !mine || value === 'newest').map(
    (value): MenuItemProps => {
      const checked = sort === value;
      const newest = value === 'newest';
      return {
        id: `sort-${value}`,
        label: localize(newest ? 'com_agents_sort_newest' : 'com_agents_sort_popular'),
        icon: checked ? <Check /> : SORT_ICONS[value],
        ariaChecked: checked,
        ariaRole: 'menuitemradio',
        onClick: () => update({ sort: newest ? undefined : value }),
      };
    },
  );
  let audience = 'all';
  if (mine) {
    audience = 'mine';
  } else if (shared) {
    audience = 'shared';
  }
  /** One audience at a time: the server applies Mine and ignores Shared beside it. */
  const showItems = (
    [
      ['all', 'com_marketplace_kind_all', <Eye key="all" />],
      ['mine', 'com_marketplace_mine', <UserRound key="mine" />],
      ['shared', 'com_marketplace_shared', <Users key="shared" />],
    ] as const
  ).map(
    ([value, label, icon]): MenuItemProps => ({
      id: `audience-${value}`,
      label: localize(label),
      icon: audience === value ? <Check /> : icon,
      ariaChecked: audience === value,
      ariaRole: 'menuitemradio',
      onClick: () =>
        update({
          mine: value === 'mine' ? '1' : undefined,
          shared: value === 'shared' ? '1' : undefined,
          ...(value === 'mine' && { sort: undefined }),
        }),
    }),
  );
  const categoryItems = [ALL, ...categories].map((value): MenuItemProps => {
    const checked = (category ?? ALL) === value;
    return {
      id: `category-${value}`,
      label: value === ALL ? localize('com_marketplace_all_categories') : value,
      icon: checked ? <Check /> : <Tag />,
      ariaChecked: checked,
      ariaRole: 'menuitemradio',
      onClick: () => update({ category: value === ALL ? undefined : value }),
    };
  });

  const items: MenuItemProps[] = [
    { id: 'sort', label: localize('com_ui_sort'), groupItems: sortItems },
    { separate: true },
    { id: 'show', label: localize('com_ui_show'), groupItems: showItems },
    { separate: true, show: categories.length > 0 },
    {
      id: 'category',
      label: localize('com_ui_category'),
      groupItems: categoryItems,
      show: categories.length > 0,
    },
    { separate: true },
    {
      id: 'clear',
      label: localize('com_ui_clear_filters'),
      icon: <RotateCcw />,
      disabled: active === 0,
      onClick: () =>
        update({ sort: undefined, mine: undefined, shared: undefined, category: undefined }),
    },
  ];

  const title =
    active > 0
      ? localize('com_ui_filters_active', { count: active })
      : localize('com_marketplace_filters');
  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      items={items}
      minWidth="14rem"
      trigger={
        <Ariakit.MenuButton
          aria-label={title}
          render={
            <Button
              type="button"
              variant="outline-toggle"
              aria-pressed={active > 0}
              className="h-9 shrink-0"
            />
          }
        >
          <ListFilter className="size-4 shrink-0" aria-hidden="true" />
          <span className="hidden sm:inline">{localize('com_marketplace_filters')}</span>
          {active > 0 && <span className="tabular-nums">{active}</span>}
        </Ariakit.MenuButton>
      }
    />
  );
}
