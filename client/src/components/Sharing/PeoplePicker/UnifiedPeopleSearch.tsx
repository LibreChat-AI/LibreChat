import React, { useState, useMemo, useRef } from 'react';
import { PrincipalType } from 'librechat-data-provider';
import { useSearchPrincipalsQuery } from 'librechat-data-provider/react-query';
import type { TPrincipal, PrincipalSearchParams } from 'librechat-data-provider';
import PeoplePickerSearchItem from './PeoplePickerSearchItem';
import { SearchPicker } from './SearchPicker';
import { ErrorCard } from '~/components/ui';
import { useLocalize } from '~/hooks';

interface UnifiedPeopleSearchProps {
  onAddPeople: (principals: TPrincipal[]) => void;
  label?: string;
  placeholder?: string;
  className?: string;
  typeFilter?: Array<PrincipalType.USER | PrincipalType.GROUP | PrincipalType.ROLE> | null;
  excludeIds?: (string | undefined)[];
}

/** What a group's row shows; groups that share it show their source instead of the address. */
const groupLabel = ({ name, email }: Pick<TPrincipal, 'name' | 'email'>) =>
  JSON.stringify([name, email].map((text) => text?.trim().toLowerCase() ?? ''));

export default function UnifiedPeopleSearch({
  onAddPeople,
  label,
  placeholder,
  className = '',
  typeFilter = null,
  excludeIds = [],
}: UnifiedPeopleSearchProps) {
  const localize = useLocalize();
  const [searchQuery, setSearchQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const searchParams: PrincipalSearchParams = useMemo(
    () => ({
      q: searchQuery,
      limit: 30,
      ...(typeFilter && typeFilter.length > 0 && { types: typeFilter }),
    }),
    [searchQuery, typeFilter],
  );

  const {
    data: searchResponse,
    isLoading: queryIsLoading,
    error,
    isError,
    refetch,
  } = useSearchPrincipalsQuery(searchParams, {
    enabled: searchQuery.length >= 2,
  });

  const isLoading = searchQuery.length >= 2 && queryIsLoading;
  /** A search that failed has found out nothing, so it does not say nobody matches. */
  const failed = searchQuery.length >= 2 && isError;

  const selectableResults = useMemo(() => {
    const results = searchResponse?.results || [];

    return results.filter(
      (result) => result.idOnTheSource && !excludeIds.includes(result.idOnTheSource),
    );
  }, [searchResponse?.results, excludeIds]);

  /** Counted before the exclusion, so a group keeps its source once the other one is picked. */
  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const result of searchResponse?.results ?? []) {
      if (result.type === PrincipalType.GROUP) {
        const label = groupLabel(result);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    return counts;
  }, [searchResponse?.results]);

  if (error) {
    console.error('Principal search error:', error);
  }

  const handlePick = (principal: TPrincipal) => {
    // Immediately add the selected person to the unified list
    onAddPeople([principal]);
  };

  return (
    <div className={`${className}`}>
      <SearchPicker<TPrincipal & { key: string; value: string }>
        options={selectableResults.map((s) => ({
          ...s,
          id: s.id ?? undefined,
          key: s.idOnTheSource || 'unknown' + 'picker_key',
          value: s.idOnTheSource || 'Unknown',
        }))}
        renderOptions={(o) => (
          <PeoplePickerSearchItem
            principal={o}
            showSource={o.type === PrincipalType.GROUP && (groupCounts.get(groupLabel(o)) ?? 0) > 1}
          />
        )}
        placeholder={placeholder || localize('com_ui_search_default_placeholder')}
        query={searchQuery}
        onQueryChange={(query: string) => {
          setSearchQuery(query);
        }}
        onPick={handlePick}
        isLoading={isLoading}
        inputRef={inputRef}
        minQueryLengthForNoResults={failed ? Infinity : 2}
        label={label || placeholder || localize('com_ui_search_default_placeholder')}
        labelClassName="sr-only"
      />
      {failed && (
        <ErrorCard
          className="mt-2"
          message={localize('com_ui_search_error')}
          action={{
            label: localize('com_ui_retry'),
            onClick: () => {
              /* The card leaves while the search runs again, so the field takes the focus. */
              inputRef.current?.focus();
              void refetch();
            },
          }}
        />
      )}
    </div>
  );
}
