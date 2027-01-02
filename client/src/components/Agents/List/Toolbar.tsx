import { Dropdown, useMediaQuery } from '@librechat/client';
import type { FilterGroup } from '~/components/ui';
import { WorkspaceSearch } from '~/components/Workspace/presentation';
import SearchBar from '~/components/Agents/SearchBar';
import { FilterMenu } from '~/components/ui';

export interface Filter extends FilterGroup {
  initial: string;
}

export interface Search {
  value: string;
  onSearch: (value: string) => void;
  label: string;
  instructions?: string;
}

const SLOT = <span className="block size-4" />;

export default function Toolbar({
  search,
  filters,
  onClear,
}: {
  search: Search;
  filters: Filter[];
  onClear: () => void;
}) {
  /* Where the bar gives the search a row of its own. */
  const phone = useMediaQuery('(width < 48rem)');
  const bar = (
    <SearchBar
      value={search.value}
      onSearch={search.onSearch}
      label={search.label}
      instructions={search.instructions}
      className={phone ? 'min-w-0 flex-1' : 'min-w-56 flex-1'}
    />
  );
  if (phone) {
    return (
      <WorkspaceSearch>
        {filters.length > 0 && (
          <FilterMenu
            groups={filters.map((filter) => ({
              ...filter,
              options: filter.options.map((option) => ({ ...option, icon: option.icon ?? SLOT })),
            }))}
            active={filters.filter(({ value, initial }) => value !== initial).length}
            onClear={onClear}
          />
        )}
        {bar}
      </WorkspaceSearch>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {bar}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {filters.map(({ id, label, value, options, onChange }) => (
          <Dropdown
            key={id}
            testId={`filter-${id}`}
            value={value}
            options={
              options.some(({ icon }) => icon != null)
                ? options.map((option) => ({ ...option, icon: option.icon ?? SLOT }))
                : options
            }
            onChange={onChange}
            /* A combobox is not named by what it contains. */
            ariaLabel={`${label}: ${options.find((option) => option.value === value)?.label ?? value}`}
            shape="default"
            className="max-w-72 [&>button]:h-9"
            renderValue={(option) => (
              <>
                <span className="text-text-secondary">{label}: </span>
                {option.label}
              </>
            )}
          />
        ))}
      </div>
    </div>
  );
}
