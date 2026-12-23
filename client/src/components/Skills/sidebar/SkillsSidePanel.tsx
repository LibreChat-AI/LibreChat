import { useState, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { useSearchParams, useLocation } from 'react-router-dom';
import type { TSkillListResponse } from 'librechat-data-provider';
import { INSIGHTS_PATH, isPagePath } from '~/components/Workspace/paths';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useSkillsOpened } from '~/hooks/useProductObservation';
import { PanelContent, ListLoading } from '~/components/ui';
import SkillListSkeleton from '../lists/SkillListSkeleton';
import { useSkillsInfiniteQuery } from '~/data-provider';
import { useDebounce, useNavScrolling } from '~/hooks';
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
  const [params] = useSearchParams();
  const activeSkillId = params.get('skill') ?? undefined;
  const location = useLocation();
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm, 250);

  const listQuery = useSkillsInfiniteQuery({
    search: debouncedSearch || undefined,
    limit: PAGE_SIZE,
  });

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
  /** The workspace renders this panel as the skills page, so its opens count as route opens */
  useSkillsOpened(
    workspace ? 'route' : 'sidebar',
    workspace || (sidebarExpanded && !isPagePath(location.pathname, INSIGHTS_PATH)),
  );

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
        isLoading={listQuery.isLoading}
        skeleton={<SkillListSkeleton />}
        className="px-3 pb-3"
      >
        <SkillListPanel
          skills={skills}
          activeSkillId={activeSkillId}
          isFiltered={debouncedSearch.trim().length > 0}
        />
        {/* Appending the next page, so the loaded rows stay put */}
        {listQuery.isFetchingNextPage && <ListLoading />}
      </PanelContent>
    </div>
  );
}
