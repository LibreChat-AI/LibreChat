import { useMemo, useState, useCallback, useEffect, useRef, useLayoutEffect, useId } from 'react';
import { Plus } from 'lucide-react';
import { useFormContext, useWatch } from 'react-hook-form';
import {
  PermissionTypes,
  Permissions,
  SkillsScope,
  resolveAgentSkillsScope,
} from 'librechat-data-provider';
import {
  Radio,
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogDescription,
  OGDialogTitle,
  FilterInput,
  TooltipAnchor,
  useMediaQuery,
} from '@librechat/client';
import type { TSkill, TSkillSummary } from 'librechat-data-provider';
import type { CategoryOption } from './CategoryFilter';
import type { AgentItem } from './items/types';
import type { AgentForm } from '~/common';
import {
  useLocalize,
  useHasAccess,
  useAuthContext,
  useToolFavorites,
  useSkillActiveState,
} from '~/hooks';
import useLoadFailure, { useStaleFailure, joinFailures } from '~/hooks/useLoadFailure';
import { useSkillsInfiniteQuery, useGetToolFavoritesQuery } from '~/data-provider';
import MarketplaceSidebar, { LibraryHeader } from './MarketplaceSidebar';
import { useWorkspace } from '~/components/Workspace/presentation';
import { CreateSkillDialog } from '~/components/Skills/dialogs';
import { SkillMode, useSkillMode } from './SkillsSection';
import MarketplaceCatalog from './MarketplaceCatalog';
import { useRefresh } from '~/components/ui/Refresh';
import { CategoryIcon } from '~/components/Prompts';
import useLibrarySearch from './useLibrarySearch';
import { buildSkillItems } from './items/catalog';
import ItemDialog from './ItemDialog/ItemDialog';
import { applyFilter } from './items/filtering';
import CategoryFilter from './CategoryFilter';
import { LoadError } from '~/components/ui';
import { itemKey } from './items/selectors';

interface SkillsDialogProps {
  open: boolean;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  onOpenChange: (open: boolean) => void;
  agentId: string;
}

type SkillView = 'marketplace' | 'mine' | 'favorites';

export default function SkillsDialog({
  open,
  triggerRef,
  onOpenChange,
  agentId,
}: SkillsDialogProps) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { user } = useAuthContext();
  const { control, getValues, setValue } = useFormContext<AgentForm>();
  const skillsField = useWatch({ control, name: 'skills' });
  const enabled = useWatch({ control, name: 'skills_enabled' });
  const stored = useWatch({ control, name: 'skills_scope' });
  const mode = resolveAgentSkillsScope(skillsField, enabled, stored);
  const changeMode = useSkillMode(mode);
  const off = workspace && mode === SkillsScope.none;
  const all = workspace && mode === SkillsScope.all;
  const {
    isActive,
    isLoading: statesLoading,
    isError: statesError,
    refetch: retryStates,
  } = useSkillActiveState();
  const [view, setView] = useState<SkillView>('marketplace');
  const hasSkillsAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });

  const skillsQuery = useSkillsInfiniteQuery({ limit: 100 }, { enabled: open && hasSkillsAccess });
  const { data: skillsData, hasNextPage, fetchNextPage, isFetching, isLoading } = skillsQuery;
  const loadError = useLoadFailure(skillsQuery);
  const staleError = useStaleFailure(skillsQuery);
  const { favoriteKeys, toggle: toggleFavorite } = useToolFavorites();
  const favorites = useGetToolFavoritesQuery({ enabled: false });
  const favoritesError = useLoadFailure(favorites);
  const staleFavorites = useStaleFailure(favorites);
  const states = useRefresh(
    {
      isError: all && statesError,
      isFetching: all && statesLoading,
      refetch: retryStates,
    },
    mode,
    { quiet: true },
  );
  const catalogFailure = joinFailures(
    loadError ?? staleError,
    states.failed ? { error: null, isRetrying: states.busy, retry: states.run } : null,
  );
  const failure = joinFailures(
    catalogFailure,
    view === 'favorites' ? (favoritesError ?? staleFavorites) : null,
  );
  const waiting = all && (statesLoading || statesError);
  const loading =
    !failure &&
    (isLoading ||
      isFetching ||
      (all && statesLoading) ||
      (view === 'favorites' && favorites.isLoading));
  const selectedIds = useMemo(
    () =>
      new Set((all || off ? [] : (skillsField ?? [])).map((id) => itemKey({ kind: 'skill', id }))),
    [all, off, skillsField],
  );

  const { search, setSearch, searchRef, onEscapeKeyDown } = useLibrarySearch();
  const [category, setCategory] = useState('all');
  const [categoryOpen, setCategoryOpen] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [all, search, view, category]);
  const [createOpen, setCreateOpen] = useState(false);
  const [detailItem, setDetailItem] = useState<AgentItem | null>(null);

  const { skills, unseenFavorites } = useMemo(() => {
    const allSkills: TSkillSummary[] = [];
    const seen = new Set<string>();
    for (const page of skillsData?.pages ?? []) {
      for (const skill of page.skills) {
        if (seen.has(skill._id)) {
          continue;
        }
        seen.add(skill._id);
        if (!all || isActive(skill)) allSkills.push(skill);
      }
    }
    const unseenFavorites = Array.from(favoriteKeys).some(
      (key) => key.startsWith('skill:') && !seen.has(key.slice('skill:'.length)),
    );
    return { skills: allSkills, unseenFavorites };
  }, [skillsData?.pages, all, isActive, favoriteKeys]);

  const catalog = useMemo(() => buildSkillItems(skills, user?.id), [skills, user?.id]);

  const categoryOptions = useMemo<CategoryOption[]>(() => {
    const seen = new Set<string>();
    const options: CategoryOption[] = [];
    for (const item of catalog) {
      if (item.kind !== 'skill') {
        continue;
      }
      const value = item.skill.category;
      if (!value || seen.has(value)) {
        continue;
      }
      seen.add(value);
      options.push({
        value,
        label: value,
        icon: <CategoryIcon category={value} className="size-4" />,
      });
    }
    return options;
  }, [catalog]);

  // The endpoint returns categories only on the skills themselves. Opening the
  // menu discovers later categories even when no first-page skill has one.
  const hasMore = hasNextPage && (view !== 'favorites' || unseenFavorites || categoryOpen);
  const searching = search.trim() !== '';
  const scan = searching || categoryOpen;
  useEffect(() => {
    if (open && hasSkillsAccess && scan && hasMore && !loading && !failure && !waiting) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [
    open,
    hasSkillsAccess,
    scan,
    hasMore,
    loading,
    failure,
    waiting,
    fetchNextPage,
    skillsData?.pages,
  ]);

  const filtered = useMemo(
    () =>
      applyFilter(
        catalog,
        { search, kind: 'skill', category, view },
        { favoritedIds: favoriteKeys },
      ),
    [catalog, search, category, view, favoriteKeys],
  );

  const pick = useCallback(
    (id: string, action: 'add' | 'toggle') => {
      const current = off ? [] : (getValues('skills') ?? []);
      if (off) changeMode(SkillsScope.selected);
      const next =
        action === 'toggle' && current.includes(id)
          ? current.filter((value) => value !== id)
          : Array.from(new Set([...current, id]));
      setValue('skills', next, { shouldDirty: true });
    },
    [changeMode, getValues, off, setValue],
  );

  const handleSkillCreated = useCallback(
    (skill: TSkill) => {
      if (!all) pick(skill._id, 'add');
      setSearch('');
      setCategory('all');
      setView('mine');
    },
    [all, pick, setSearch],
  );

  const handleToggle = useCallback((item: AgentItem) => pick(item.id, 'toggle'), [pick]);

  const filteredView = searching || category !== 'all';
  const defaultEmpty = view === 'marketplace' ? 'com_ui_no_skills_found' : undefined;
  const emptyKey = filteredView ? 'com_ui_no_results_found' : defaultEmpty;
  const clear = () => {
    setView('marketplace');
    setSearch('');
    setCategory('all');
  };
  const create = hasCreateAccess && (
    <Button
      type="button"
      variant="outline-toggle"
      size="sm"
      onClick={() => setCreateOpen(true)}
      className={workspace ? 'h-auto min-h-9 min-w-0 whitespace-normal' : 'min-w-0'}
    >
      <Plus className="size-4 shrink-0" aria-hidden="true" />
      <span className={workspace ? 'wrap-anywhere' : 'truncate'}>
        {localize('com_ui_create_skill')}
      </span>
    </Button>
  );
  const categories = (
    <CategoryFilter
      open={categoryOpen}
      setOpen={setCategoryOpen}
      hasMore={hasNextPage}
      options={categoryOptions}
      value={category}
      onChange={setCategory}
    />
  );
  const changeView = (value: SkillView) => {
    setView(value);
    setCategory('all');
  };

  // The side panel keeps its existing search and keyboard-navigable filter group.
  const desktop = useMediaQuery('(min-width: 48rem)');
  const searchId = useId();
  const views = (
    <Radio
      wrap
      options={[
        { value: 'marketplace', label: localize('com_ui_all_proper') },
        { value: 'mine', label: localize('com_ui_tools_view_made_by_you') },
        { value: 'favorites', label: localize('com_ui_tools_view_favorites') },
      ]}
      value={view}
      onChange={(value) => changeView(value as SkillView)}
      buttonClassName="my-1 touch:min-h-11"
      aria-label={localize('com_ui_skills_filter')}
    />
  );
  const add = hasCreateAccess && (
    <TooltipAnchor
      description={localize('com_ui_create_skill')}
      render={
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="touch:min-h-11 ms-auto size-[2.625rem] shrink-0 self-start md:ms-0"
          onClick={() => setCreateOpen(true)}
          aria-label={localize('com_ui_create_skill')}
        >
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
  const field = (
    <div className="flex min-w-0 basis-full items-center gap-2 md:grow md:basis-0">
      <FilterInput
        surface="dialog"
        ref={searchRef}
        inputId={searchId}
        containerClassName="min-w-0 flex-1"
        label={localize('com_ui_search_skills')}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        className="h-[2.625rem]"
      />
      {categories}
    </div>
  );
  return (
    <OGDialog triggerRef={triggerRef} open={open} onOpenChange={onOpenChange}>
      <OGDialogContent
        onEscapeKeyDown={onEscapeKeyDown}
        showCloseButton={!workspace}
        fullScreenOnMobile={workspace}
        className="h-dvh max-h-dvh w-full max-w-full overflow-hidden p-4 md:h-[min(92dvh,46rem)] md:w-11/12 md:max-w-[64rem] md:px-5"
      >
        <OGDialogDescription className="sr-only">
          {localize('com_ui_skills_dialog_description')}
        </OGDialogDescription>
        <div className="flex min-h-0 min-w-0 flex-col">
          {workspace ? (
            <>
              <LibraryHeader
                title={localize('com_ui_skills')}
                searchLabel={localize('com_ui_search_skills')}
                searchRef={searchRef}
                search={search}
                onSearch={setSearch}
                create={create}
              />
              <div className="mt-2 flex shrink-0 flex-col gap-1 md:flex-row md:items-center md:gap-3">
                <MarketplaceSidebar activeView={view} activeKind="skill" onSelectView={changeView}>
                  {categories}
                </MarketplaceSidebar>
                <div className="shrink-0 self-start md:ms-auto md:self-center">
                  <SkillMode mode={mode} onChange={() => setCategory('all')} />
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 pe-10">
                <OGDialogTitle>{localize('com_ui_skills')}</OGDialogTitle>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {desktop ? (
                  <>
                    {add}
                    {field}
                    {views}
                  </>
                ) : (
                  <>
                    {views}
                    {add}
                    {field}
                  </>
                )}
              </div>
            </div>
          )}
          <div ref={scroll} className="-mx-1 mt-2 min-h-0 flex-1 overflow-y-auto p-1">
            {failure && (
              <LoadError
                beside={!waiting && skills.length > 0}
                className="mb-2"
                title={localize(
                  catalogFailure ? 'com_ui_skills_list_load_error' : 'com_ui_favorites_load_error',
                )}
                failure={failure}
              />
            )}
            <MarketplaceCatalog
              key={JSON.stringify([all, search, view, category])}
              items={waiting ? [] : filtered}
              selectedIds={selectedIds}
              onToggle={all ? setDetailItem : handleToggle}
              onConfigure={setDetailItem}
              readOnly={all}
              view={view}
              loading={loading || (scan && hasMore && !failure)}
              failed={!!failure}
              hasMore={hasMore && !scan}
              loadMore={() => void fetchNextPage({ cancelRefetch: false })}
              favoriteKeys={favoriteKeys}
              onToggleFavorite={toggleFavorite}
              emptyKey={emptyKey}
              onClear={filteredView || view !== 'marketplace' ? clear : undefined}
              ariaLabel={localize('com_ui_skills')}
            />
          </div>
        </div>
        <ItemDialog item={detailItem} agentId={agentId} onClose={() => setDetailItem(null)} />
        <CreateSkillDialog
          isOpen={createOpen}
          setIsOpen={setCreateOpen}
          onCreated={handleSkillCreated}
        />
      </OGDialogContent>
    </OGDialog>
  );
}
