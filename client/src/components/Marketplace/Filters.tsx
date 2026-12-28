import { LISTING_SORTS } from 'librechat-data-provider';
import { Tag, Eye, Clock, Users, UserRound, TrendingUp } from 'lucide-react';
import type { ListingSort } from 'librechat-data-provider';
import type { FilterGroup } from '~/components/ui';
import { FilterMenu } from '~/components/ui';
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
  labels,
  update,
}: {
  sort: ListingSort;
  mine: boolean;
  shared: boolean;
  category?: string;
  categories: string[];
  labels?: Map<string, string>;
  update: (changes: Changes) => void;
}) {
  const localize = useLocalize();
  /** Mine has its own order, so a sort is neither offered nor counted there. */
  const active =
    (sort !== 'newest' && !mine ? 1 : 0) + (mine ? 1 : 0) + (shared ? 1 : 0) + (category ? 1 : 0);
  let audience = 'all';
  if (mine) {
    audience = 'mine';
  } else if (shared) {
    audience = 'shared';
  }

  const groups: FilterGroup[] = [
    {
      /** One audience at a time: the server applies Mine and ignores Shared beside it. */
      id: 'audience',
      label: localize('com_ui_show'),
      value: audience,
      options: [
        { value: 'all', label: localize('com_marketplace_kind_all'), icon: <Eye /> },
        { value: 'mine', label: localize('com_marketplace_mine'), icon: <UserRound /> },
        { value: 'shared', label: localize('com_marketplace_shared'), icon: <Users /> },
      ],
      onChange: (value) =>
        update({
          mine: value === 'mine' ? '1' : undefined,
          shared: value === 'shared' ? '1' : undefined,
          ...(value === 'mine' && { sort: undefined }),
        }),
    },
  ];
  if (!mine) {
    groups.push({
      id: 'sort',
      label: localize('com_ui_sort'),
      value: sort,
      options: LISTING_SORTS.map((value) => ({
        value,
        label: localize(value === 'newest' ? 'com_agents_sort_newest' : 'com_agents_sort_popular'),
        icon: SORT_ICONS[value],
      })),
      onChange: (value) => update({ sort: value === 'newest' ? undefined : value }),
    });
  }
  if (categories.length > 0) {
    groups.push({
      id: 'category',
      label: localize('com_ui_category'),
      value: category ?? ALL,
      options: [ALL, ...categories].map((value) => ({
        value,
        label:
          value === ALL
            ? localize('com_marketplace_all_categories')
            : (labels?.get(value) ?? value),
        icon: <Tag />,
      })),
      onChange: (value) => update({ category: value === ALL ? undefined : value }),
    });
  }

  return (
    <FilterMenu
      groups={groups}
      active={active}
      onClear={() =>
        update({ sort: undefined, mine: undefined, shared: undefined, category: undefined })
      }
    />
  );
}
