import { useId, useMemo } from 'react';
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
import type { TFile } from 'librechat-data-provider';
import type { Table } from '@tanstack/react-table';
import type { MenuItemProps } from '~/common';
import { useLocalize } from '~/hooks';
import { fileLabel } from './labels';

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
      items={items}
      trigger={
        <MenuButton
          aria-label={title}
          disabled={disabled}
          render={<Button variant={active ? 'secondary' : 'outline'} size="sm" />}
        >
          {icon}
          <span className="hidden sm:inline">{title}</span>
        </MenuButton>
      }
    />
  );
}

export function Controls({ table }: { table: Table<TFile> }) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const filters = table.getState().columnFilters.filter((filter) => filter.id !== 'filename');
  const data = table.options.data;
  const choices = useMemo(() => {
    const collator = new Intl.Collator(i18n.language);
    function choicesFor(group: 'source' | 'context') {
      return [...new Set(data.map((file) => fileLabel(group, file[group])))]
        .map((key) => ({ key, label: localize(key) }))
        .sort((a, b) => collator.compare(a.label, b.label));
    }
    return { source: choicesFor('source'), context: choicesFor('context') };
  }, [data, i18n.language, localize]);
  const options = (id: 'source' | 'context', title: string): MenuItemProps[] => {
    const column = table.getColumn(id);
    const values = choices[id];
    return [
      {
        id: id + '-group',
        label: title,
        groupItems: values.map(({ key: value, label }) => {
          const selected = column?.getFilterValue() === value;
          const Icon = id === 'source' ? HardDrive : Tag;
          return {
            id: id + '-' + value,
            label,
            ariaChecked: selected,
            icon: selected ? <Check /> : <Icon />,
            onClick: () => column?.setFilterValue(selected ? undefined : value),
          };
        }),
      },
    ];
  };
  const filterItems = [
    ...options('source', localize('com_files_stored_in')),
    { separate: true, show: data.length > 0 },
    ...options('context', localize('com_files_used_for')),
    { separate: true, show: data.length > 0 },
    {
      label: localize('com_ui_clear_filters'),
      icon: <RotateCcw />,
      disabled: !filters.length,
      onClick: () =>
        table.setColumnFilters((old) => old.filter((filter) => filter.id === 'filename')),
    },
  ];
  const sort = table.getState().sorting[0];
  const icons: Record<string, React.ReactNode> = {
    updatedAt: <Calendar />,
    filename: <ArrowDownAZ />,
    bytes: <Weight />,
  };
  const sortItems = [
    { id: 'updatedAt', desc: true, label: localize('com_ui_sort_newest') },
    { id: 'updatedAt', desc: false, label: localize('com_ui_sort_oldest') },
    { id: 'filename', desc: false, label: localize('com_ui_sort_a_z') },
    { id: 'filename', desc: true, label: localize('com_ui_sort_z_a') },
    { id: 'bytes', desc: true, label: localize('com_files_largest_first') },
    { id: 'bytes', desc: false, label: localize('com_files_smallest_first') },
  ].map(
    ({ id, desc, label }): MenuItemProps => ({
      icon: sort?.id === id && sort.desc === desc ? <Check /> : icons[id],
      id: id + String(desc),
      label,
      ariaLabel: label,
      ariaChecked: sort?.id === id && sort.desc === desc,
      ariaRole: 'menuitemradio',
      onClick: () => table.setSorting([{ id, desc }]),
    }),
  );
  return (
    <>
      <Menu
        active={filters.length > 0}
        disabled={!data.length && !filters.length}
        title={
          filters.length
            ? localize('com_ui_filters_active', { count: filters.length })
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
}
