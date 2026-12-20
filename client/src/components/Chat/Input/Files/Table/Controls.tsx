import { memo, useId, useMemo } from 'react';
import { atom, useAtom } from 'jotai';
import { MenuButton } from '@ariakit/react';
import { useTranslation } from 'react-i18next';
import { Button, DropdownPopup } from '@librechat/client';
import {
  ArrowUpDown,
  ListFilter,
  HardDrive,
  Tag,
  Check,
  Calendar,
  ArrowDownAZ,
  Weight,
  RotateCcw,
} from 'lucide-react';
import type {
  FileListFacets,
  FileListSortBy,
  FileListSortOrder,
  TFile,
} from 'librechat-data-provider';
import type { MenuItemProps } from '~/common';
import { fileFilterValue, fileLabel } from './labels';
import { useLocalize } from '~/hooks';

function Menu({
  title,
  disabled,
  active,
  items,
  icon,
}: {
  title: string;
  disabled?: boolean;
  active?: boolean;
  items: MenuItemProps[];
  icon: React.ReactNode;
}) {
  const id = useId();
  const visibility = useMemo(() => atom(false), []);
  const [open, setOpen] = useAtom(visibility);
  return (
    <DropdownPopup
      menuId={id}
      isOpen={open}
      setIsOpen={setOpen}
      mountByState
      items={items}
      trigger={
        <MenuButton
          aria-label={title}
          aria-pressed={active}
          disabled={disabled}
          render={<Button variant="outline-toggle" size="sm" />}
        >
          {icon}
          <span className="hidden sm:inline">{title}</span>
        </MenuButton>
      }
    />
  );
}

export const Controls = memo(function Controls({
  data,
  facets,
  source,
  context,
  onSourceChange,
  onContextChange,
  onClearFilters,
  sortBy,
  sortOrder,
  onSortChange,
}: {
  data: TFile[];
  facets?: FileListFacets;
  source?: string;
  context?: string;
  onSourceChange: (value?: string) => void;
  onContextChange: (value?: string) => void;
  onClearFilters: () => void;
  sortBy: FileListSortBy;
  sortOrder: FileListSortOrder;
  onSortChange: (sortBy: FileListSortBy, sortOrder: FileListSortOrder) => void;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const activeFilterCount = (source ? 1 : 0) + (context ? 1 : 0);

  const choices = useMemo(() => {
    const collator = new Intl.Collator(i18n.language);
    function choicesFor(group: 'source' | 'context') {
      const rawValues =
        group === 'source'
          ? (facets?.sources ?? data.map((file) => file.source ?? null))
          : (facets?.contexts ?? data.map((file) => file.context ?? null));
      const activeValue = group === 'source' ? source : context;
      const normalized = new Set<string>(rawValues.map((raw) => fileFilterValue(group, raw)));
      if (activeValue) {
        normalized.add(activeValue);
      }
      return [...normalized]
        .map((value) => ({ value, label: localize(fileLabel(group, value)) }))
        .sort((a, b) => collator.compare(a.label, b.label));
    }
    return { source: choicesFor('source'), context: choicesFor('context') };
  }, [data, facets, source, context, i18n.language, localize]);

  const hasChoices = choices.source.length > 0 || choices.context.length > 0;

  const options = (id: 'source' | 'context', title: string): MenuItemProps[] => {
    const current = id === 'source' ? source : context;
    const setFilter = id === 'source' ? onSourceChange : onContextChange;
    const values = choices[id];
    return [
      {
        id: id + '-group',
        label: title,
        groupItems: values.map(({ value, label }) => {
          const selected = current === value;
          const Icon = id === 'source' ? HardDrive : Tag;
          return {
            id: id + '-' + value,
            label,
            ariaChecked: selected,
            icon: selected ? <Check /> : <Icon />,
            onClick: () => setFilter(selected ? undefined : value),
          };
        }),
      },
    ];
  };

  const filterItems = [
    ...options('source', localize('com_files_stored_in')),
    { separate: true, show: hasChoices },
    ...options('context', localize('com_files_used_for')),
    { separate: true, show: hasChoices },
    {
      label: localize('com_ui_clear_filters'),
      icon: <RotateCcw />,
      disabled: activeFilterCount === 0,
      onClick: onClearFilters,
    },
  ];

  const icons: Record<FileListSortBy, React.ReactNode> = {
    updatedAt: <Calendar />,
    filename: <ArrowDownAZ />,
    bytes: <Weight />,
  };

  const sortItems = (
    [
      { id: 'updatedAt', order: 'desc', label: localize('com_ui_sort_newest') },
      { id: 'updatedAt', order: 'asc', label: localize('com_ui_sort_oldest') },
      { id: 'filename', order: 'asc', label: localize('com_ui_sort_a_z') },
      { id: 'filename', order: 'desc', label: localize('com_ui_sort_z_a') },
      { id: 'bytes', order: 'desc', label: localize('com_files_largest_first') },
      { id: 'bytes', order: 'asc', label: localize('com_files_smallest_first') },
    ] as const
  ).map(({ id, order, label }): MenuItemProps => {
    const checked = sortBy === id && sortOrder === order;
    return {
      icon: checked ? <Check /> : icons[id],
      id: id + order,
      label,
      ariaLabel: label,
      ariaChecked: checked,
      ariaRole: 'menuitemradio',
      onClick: () => onSortChange(id, order),
    };
  });

  return (
    <>
      <Menu
        active={activeFilterCount > 0}
        disabled={!hasChoices && activeFilterCount === 0}
        title={
          activeFilterCount
            ? localize('com_ui_filters_active', { count: activeFilterCount })
            : localize('com_files_filters')
        }
        icon={<ListFilter aria-hidden="true" className="size-4" />}
        items={filterItems}
      />
      <Menu
        title={localize('com_ui_sort')}
        icon={<ArrowUpDown aria-hidden="true" className="size-4" />}
        items={[
          { label: localize('com_ui_sort_updated'), groupItems: sortItems.slice(0, 2) },
          { label: localize('com_ui_name'), groupItems: sortItems.slice(2, 4) },
          { label: localize('com_ui_size'), groupItems: sortItems.slice(4, 6) },
        ]}
      />
    </>
  );
});
