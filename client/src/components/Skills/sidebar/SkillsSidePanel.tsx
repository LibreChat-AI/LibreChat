import { useState, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useSearchParams } from 'react-router-dom';
import type { TSkillListResponse } from 'librechat-data-provider';
import useLoadFailure, { useStaleFailure } from '~/hooks/useLoadFailure';
import { PanelContent, ListLoading, LoadError } from '~/components/ui';
import { useDebounce, useLocalize, useNavScrolling } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import SkillListSkeleton from '../lists/SkillListSkeleton';
import { useSkillsInfiniteQuery } from '~/data-provider';
import SkillListPanel from '../lists/SkillList';
import FilterSkills from './FilterSkills';
import { cn } from '~/utils';
import store from '~/store';

/** A first page that fills a tall panel, so opening it does not immediately fetch a second one to fill the gap. */
const PAGE_SIZE = 50;

interface SkillsSidePanelProps {
  className?: string;
}

/**
 * Skills sidebar panel.
 * Header: filter input + create menu, matching the other side panels.
 */

export default function SkillsSidePanel({ className }: SkillsSidePanelProps) {
  const localize = useLocalize();
  const [params] = useSearchParams();
  const activeSkillId = params.get('skill') ?? undefined;
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm, 250);

  const listQuery = useSkillsInfiniteQuery({
    search: debouncedSearch || undefined,
    limit: PAGE_SIZE,
  });

  const loadError = useLoadFailure(listQuery);
  const staleError = useStaleFailure(listQuery);
  const failed = loadError != null;

  const pages = useMemo(() => listQuery.data?.pages ?? [], [listQuery.data]);
  const skills = useMemo(() => pages.flatMap((page) => page.skills), [pages]);

  const lastPage = pages[pages.length - 1];
  const nextCursor = lastPage?.has_more === true ? lastPage.after : null;

  const isSearchSettled =
    searchTerm === debouncedSearch &&
    !listQuery.isLoading &&
    !listQuery.isError &&
    listQuery.isPreviousData !== true;

  /** A collapsed sidebar keeps this panel mounted, so stop draining pages into it */
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);
  const workspace = useWorkspace();

  const { containerRef } = useNavScrolling<TSkillListResponse>({
    nextCursor,
    isFetchingNext: listQuery.isFetchingNextPage,
    fetchNextPage: listQuery.fetchNextPage,
    enabled: workspace || sidebarExpanded,
  });

  return (
    <div
      className={cn(
        'border-border-light flex h-full w-full flex-col overflow-hidden border-e pt-2',
        className,
        workspace && 'pt-0',
      )}
    >
      <FilterSkills
        searchTerm={searchTerm}
        onSearchChange={(e) => setSearchTerm(e.target.value)}
        resultCount={isSearchSettled ? skills.length : undefined}
        hasMoreResults={nextCursor != null}
      />

      {/* Only the list scrolls */}
      <PanelContent
        ref={containerRef}
        isLoading={listQuery.isLoading && !failed}
        skeleton={<SkillListSkeleton />}
        className="px-3 pb-3"
      >
        {failed ? (
          <LoadError
            title={localize('com_ui_skills_list_load_error')}
            failure={loadError}
            active={workspace || sidebarExpanded}
          />
        ) : (
          <SkillListPanel
            skills={skills}
            activeSkillId={activeSkillId}
            isFiltered={debouncedSearch.trim().length > 0}
          />
        )}
        {/* Appending the next page, so the loaded rows stay put */}
        {listQuery.isFetchingNextPage && <ListLoading />}
        {staleError != null && (
          <LoadError
            beside
            title={localize('com_ui_skills_list_load_error')}
            failure={staleError}
          />
        )}
      </PanelContent>
    </div>
  );
}
