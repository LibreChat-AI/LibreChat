import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, Plus, X } from 'lucide-react';
import { useFormContext, useWatch } from 'react-hook-form';
import { SkillsScope, resolveAgentSkillsScope } from 'librechat-data-provider';
import {
  SectionIcons,
  EmptyState,
  InfoHoverCard,
  TooltipAnchor,
  Button,
  Radio,
} from '@librechat/client';
import type { TSkillSummary } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { AgentItem } from './items/types';
import type { AgentForm } from '~/common';
import { useLocalize, useAuthContext, useSkillActiveState } from '~/hooks';
import { AddButton, RowHead } from '~/components/Workspace/Page/Section';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useStaleFailure } from '~/hooks/useLoadFailure';
import { useSkillsInfiniteQuery } from '~/data-provider';
import { Collapse, ErrorCard } from '~/components/ui';
import { buildSkillItems } from './items/catalog';
import { getIconForItem } from './items/icons';
import List, { CompactEmpty } from './List';
import { cn } from '~/utils';

interface Props {
  /** Selected skills, resolved to catalog items by the parent's shared lookup. */
  items: AgentItem[];
  onInfo: (item: AgentItem) => void;
  onRemove: (item: AgentItem) => void;
  onAdd: React.MouseEventHandler<HTMLButtonElement>;
  /** Resets list expansion when switching agents. */
  resetKey?: string;
}

/** Segment order is fixed: least to most exposure. */
const MODES = [SkillsScope.none, SkillsScope.all, SkillsScope.selected] as const;

const MODE_LABELS: Record<SkillsScope, TranslationKeys> = {
  [SkillsScope.none]: 'com_ui_skills_mode_off',
  [SkillsScope.all]: 'com_ui_skills_mode_all',
  [SkillsScope.selected]: 'com_ui_skills_mode_selected',
};

const ROW = 'flex items-center gap-2.5 px-3 py-2.5';
/** A tool row's anatomy (`ToolRow`), so a page's two lists share one rhythm. */
const PAGE_ROW = 'flex min-h-12 items-center gap-2.5 rounded-lg px-2 py-1.5';
const CHIP = 'flex size-7 shrink-0 items-center justify-center rounded-md';

/**
 * Which count phrasing the header row uses.
 *
 * While pages remain the number describes what has been loaded, not a floor on
 * what is available. `hasNextPage` tracks raw pagination, and the rows are
 * filtered to the runtime-active ones, so the later pages may add nothing: 30
 * active skills followed only by deactivated ones would read as "30+
 * available" while 30 is the true total. Reporting the loaded count instead
 * cannot overstate the catalog.
 */
function availableCountKey(count: number, hasMore: boolean): TranslationKeys {
  if (hasMore) {
    return count === 1
      ? 'com_ui_skills_available_count_loaded_one'
      : 'com_ui_skills_available_count_loaded';
  }
  return count === 1 ? 'com_ui_skills_available_count_one' : 'com_ui_skills_available_count';
}

function SkillIcon({ item }: { item: AgentItem }) {
  const { Icon, colorClass } = getIconForItem(item);
  return (
    <span className={cn(CHIP, colorClass)} aria-hidden="true">
      <Icon className="size-3.5" />
    </span>
  );
}

export function useSkillMode(mode: SkillsScope, onChange?: () => void) {
  const { control, setValue, formState } = useFormContext<AgentForm>();
  const workspace = useWorkspace();
  // The dialog switch and card picker share the form, including the original authoring choice.
  const restoreAuthoring = !workspace || formState?.defaultValues?.skill_authoring_enabled === true;
  const authoringEnabledValue = useWatch({ control, name: 'skill_authoring_enabled' });
  /** The mode is the single source of truth for catalog exposure, so each
   *  segment writes it outright. `skills` is deliberately left alone: `all` and
   *  `off` ignore the allowlist at runtime, which is what lets a return to
   *  `selected` restore the previous picks. */
  return useCallback(
    (next: string) => {
      const scope = next as SkillsScope;
      /** Compared against the resolved mode, not the persisted scope: a
       *  disabled agent that kept `skills_scope: all` renders as Off, and
       *  matching on the raw field would swallow the click that re-enables it
       *  while `Radio` moved its own selection. */
      if (scope === mode) {
        return;
      }
      onChange?.();
      setValue('skills_enabled', scope !== SkillsScope.none, { shouldDirty: true });
      setValue('skills_scope', scope, { shouldDirty: true });
      /** Authoring is a separate capability: turning skills Off clears a live
       *  flag without stamping `false` onto agents that never set it, and
       *  re-enabling skills from Off restores a previously cleared flag while
       *  All <-> Selected switches keep an explicit API opt-out intact. */
      if (scope === SkillsScope.none) {
        if (authoringEnabledValue === true) {
          setValue('skill_authoring_enabled', false, { shouldDirty: true });
        }
      } else if (mode === SkillsScope.none && restoreAuthoring && authoringEnabledValue === false) {
        setValue('skill_authoring_enabled', true, { shouldDirty: true });
      }
    },
    [authoringEnabledValue, mode, onChange, restoreAuthoring, setValue],
  );
}

export function SkillMode({ mode, onChange }: { mode: SkillsScope; onChange?: () => void }) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const handleModeChange = useSkillMode(mode, onChange);
  const modeOptions = useMemo(
    () => MODES.map((value) => ({ value, label: localize(MODE_LABELS[value]) })),
    [localize],
  );

  return (
    <Radio
      options={modeOptions}
      value={mode}
      onChange={handleModeChange}
      size="sm"
      buttonClassName={workspace ? 'touch:min-h-11' : undefined}
      aria-label={workspace ? localize('com_ui_skills') : undefined}
      aria-labelledby={workspace ? undefined : 'skills-mode-label'}
    />
  );
}

export default function SkillsSection({ items, onInfo, onRemove, onAdd, resetKey }: Props) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { user } = useAuthContext();
  /** The count is only as trustworthy as the per-user overrides behind it:
   *  until they resolve the hook reports every skill active, which would list
   *  a deliberately deactivated owned or deployment skill as available. */
  const {
    isActive,
    isLoading: statesLoading,
    isError: statesError,
    refetch: refetchStates,
  } = useSkillActiveState();
  const { setValue, control } = useFormContext<AgentForm>();
  const [allExpanded, setAllExpanded] = useState(false);

  const skillsValue = useWatch({ control, name: 'skills' });
  const skillsEnabledValue = useWatch({ control, name: 'skills_enabled' });
  const skillsScopeValue = useWatch({ control, name: 'skills_scope' });
  /** Legacy agents persist no explicit scope; the shared resolver maps their
   *  enabled + allowlist shape onto one of the three modes. */
  const mode = resolveAgentSkillsScope(skillsValue, skillsEnabledValue, skillsScopeValue);

  /** Which body the single collapse holds. It lags `none` on purpose: only one
   *  wrapper animates, so switching All <-> Selected swaps content at a fixed
   *  height with no vertical motion, while Off still tweens open and closed
   *  with the outgoing body still mounted to collapse against. */
  const [bodyMode, setBodyMode] = useState(mode === SkillsScope.none ? SkillsScope.selected : mode);
  if (mode !== SkillsScope.none && mode !== bodyMode) {
    setBodyMode(mode);
  }

  const authoringEnabledValue = useWatch({ control, name: 'skill_authoring_enabled' });

  /** Two shapes the section has to reconcile with what it displays. Neither
   *  dirties the form: they are normalizations the user did not ask for, and
   *  they must not light up Save on an untouched agent.
   *
   *  1. `skills_enabled` with no explicit scope, where the meaning depends on
   *     whether the allowlist is empty. Pin the resolved scope so the next
   *     save persists the new shape.
   *  2. Either capability flag left on under a resolved Off, which
   *     `skills_enabled: true` with `skills_scope: none` produces through the
   *     API. `skillDeps` exposes the skill-authoring tools for either flag, so
   *     that shape runs with skills the section reports as disabled, and
   *     clicking the already-selected Off segment cannot clear it. Off means
   *     no skills at all, which is what selecting Off already writes. */
  useEffect(() => {
    if (skillsEnabledValue === true && skillsScopeValue === undefined) {
      setValue('skills_scope', mode, { shouldDirty: false });
    }
    if (mode !== SkillsScope.none) {
      return;
    }
    if (skillsEnabledValue === true) {
      setValue('skills_enabled', false, { shouldDirty: false });
    }
    if (authoringEnabledValue === true) {
      setValue('skill_authoring_enabled', false, { shouldDirty: false });
    }
  }, [mode, skillsEnabledValue, skillsScopeValue, authoringEnabledValue, setValue]);

  /** Selected observes the same first page the parent uses to resolve the saved ids. */
  const query = useSkillsInfiniteQuery(
    { limit: 100 },
    { enabled: mode === SkillsScope.all || (workspace && mode === SkillsScope.selected) },
  );

  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isError, refetch } = query;
  const stale = useStaleFailure(query);

  /** The first page is enough for the collapsed header; the rest is only worth
   *  fetching once the list is open. The accessible catalog is unbounded and
   *  the endpoint caps a page at 100, so paging it eagerly would cost a serial
   *  request per 100 skills merely to view an All-scoped agent. */
  useEffect(() => {
    if (isError || mode !== SkillsScope.all || !allExpanded) {
      return;
    }
    if (hasNextPage && !isFetchingNextPage) {
      fetchNextPage();
    }
  }, [mode, allExpanded, hasNextPage, isFetchingNextPage, isError, fetchNextPage]);

  /** The list endpoint returns every skill the user can VIEW, but the runtime
   *  injects only the ones `resolveSkillActive` keeps: a per-user override in
   *  `skillStates`, else the owner/`defaultActiveOnShare` default. Counting the
   *  raw list would promise skills the agent will never receive, so this shares
   *  the same `isActive` predicate the chat-side picker filters on. */
  const availableSkills = useMemo(() => {
    if (workspace) return [];
    const all: TSkillSummary[] = [];
    const seen = new Set<string>();
    for (const page of data?.pages ?? []) {
      for (const skill of page.skills) {
        if (seen.has(skill._id) || !isActive(skill)) {
          continue;
        }
        seen.add(skill._id);
        all.push(skill);
      }
    }
    return buildSkillItems(all, user?.id);
  }, [workspace, data?.pages, user?.id, isActive]);

  /** Both requests have to land before the catalog can be described: the
   *  skills themselves, and the overrides that decide which of them the
   *  runtime would actually inject. */
  const catalogError = isError || statesError === true;
  const catalogLoading = data == null || statesLoading === true;
  const count = availableSkills.length;
  const countLabel = catalogLoading
    ? localize('com_ui_loading')
    : localize(availableCountKey(count, hasNextPage === true), { count });

  const handleRetry = useCallback(() => {
    if (workspace && stale) {
      stale.retry();
    } else {
      void refetch();
    }
    void refetchStates?.();
  }, [refetch, refetchStates, stale, workspace]);

  const showAddInHeader = mode === SkillsScope.selected;

  if (workspace) {
    return (
      <section aria-labelledby="skills-mode-label" className="flex w-full min-w-0 flex-col gap-2">
        <RowHead
          id="skills-mode-label"
          label={localize('com_ui_skills')}
          info={localize('com_ui_skills_info')}
        >
          <AddButton showLabel label={localize('com_ui_skills_add_row')} onClick={onAdd} />
        </RowHead>
        {mode === SkillsScope.none && (
          <CompactEmpty icon={SectionIcons.skills} title={localize('com_ui_skills_off')} />
        )}
        {mode !== SkillsScope.none && catalogError && (
          <ErrorCard
            message={localize('com_ui_skills_load_error')}
            action={{ label: localize('com_ui_retry'), onClick: handleRetry }}
          />
        )}
        {mode === SkillsScope.all && (
          <button
            type="button"
            onClick={onAdd}
            className={cn(
              PAGE_ROW,
              'hover:bg-surface-secondary focus-visible:ring-focus-control -mx-2 w-[calc(100%+1rem)] text-start focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
            )}
          >
            <span className={CHIP}>
              <SectionIcons.skills className="size-4" aria-hidden="true" />
            </span>
            <span className="text-text-primary truncate text-sm font-medium">
              {localize('com_agents_all_skills')}
            </span>
          </button>
        )}
        {mode === SkillsScope.selected && !catalogError && catalogLoading && (
          <p role="status" className="text-text-secondary text-sm">
            {localize('com_ui_loading')}
          </p>
        )}
        {mode === SkillsScope.selected &&
          (!catalogError || items.length > 0) &&
          !catalogLoading && (
            <List
              minRows={1}
              items={items}
              resetKey={resetKey}
              getKey={(item) => item.id}
              empty={{ icon: SectionIcons.skills, title: localize('com_ui_skills_empty') }}
              renderItem={(item) => (
                <div className="hover:bg-surface-secondary flex min-h-12 items-center rounded-lg transition-colors has-[[data-skill-remove]:hover]:bg-transparent">
                  <button
                    type="button"
                    aria-label={item.name}
                    onClick={() => onInfo(item)}
                    className={cn(
                      PAGE_ROW,
                      'focus-visible:ring-focus-control min-w-0 flex-1 text-start focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
                    )}
                  >
                    <SkillIcon item={item} />
                    <span className="min-w-0">
                      <span className="text-text-primary block truncate text-sm font-medium">
                        {item.name}
                      </span>
                      {item.description && (
                        <span className="text-text-secondary block truncate text-xs">
                          {item.description}
                        </span>
                      )}
                    </span>
                  </button>
                  <TooltipAnchor
                    description={localize('com_ui_skills_remove', { name: item.name })}
                    render={
                      <Button
                        type="button"
                        variant="quiet"
                        size="icon-xs"
                        shape="nested"
                        data-skill-remove=""
                        data-row-remove=""
                        onClick={() => onRemove(item)}
                        aria-label={localize('com_ui_skills_remove', { name: item.name })}
                        className="me-2 shrink-0"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </Button>
                    }
                  />
                </div>
              )}
            />
          )}
      </section>
    );
  }

  return (
    <div className="mb-3 flex w-full flex-col">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            id="skills-mode-label"
            className="text-text-secondary truncate text-xs font-medium tracking-wide uppercase"
          >
            {localize('com_ui_skills')}
          </span>
          <InfoHoverCard text={localize('com_ui_skills_empty_hint')} />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {showAddInHeader && (
            <button
              type="button"
              onClick={onAdd}
              aria-label={localize('com_ui_skills_add_row')}
              data-return-focus
              className="text-text-secondary hover:bg-surface-secondary hover:text-text-primary focus-visible:ring-focus-control flex size-7 items-center justify-center rounded-lg transition focus:outline-hidden focus-visible:ring-2"
            >
              <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
          <SkillMode mode={mode} />
        </div>
      </div>

      {/** One animator for the whole body: opening from Off, swapping All for
       *   Selected, and expanding the available list all tween the same
       *   measured height. */}
      <Collapse open={mode !== SkillsScope.none}>
        <div className="pt-2">
          {bodyMode === SkillsScope.all && catalogError && (
            <>
              {/** A failed catalog request must not read as an empty catalog: the
               *  agent still uses every skill it can reach at runtime, so report
               *  the failure and offer a retry instead of a count derived from
               *  missing data. Mirrors the picker's alert. */}
              <div
                role="alert"
                className={cn(
                  ROW,
                  'border-border-light text-text-secondary justify-between rounded-lg border-[0.5px] text-sm',
                )}
              >
                <span className="truncate">{localize('com_ui_skills_load_error')}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleRetry}
                  className="shrink-0"
                >
                  {localize('com_ui_retry')}
                </Button>
              </div>
            </>
          )}
          {bodyMode === SkillsScope.all && !catalogError && (
            <div className="border-border-light overflow-hidden rounded-lg border-[0.5px]">
              <button
                type="button"
                onClick={() => setAllExpanded((prev) => !prev)}
                aria-expanded={allExpanded}
                aria-controls="skills-all-list"
                className={cn(
                  ROW,
                  'hover:bg-surface-secondary focus-visible:ring-focus-control w-full text-start transition-colors focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
                )}
              >
                <ChevronRight
                  className={cn(
                    'text-text-secondary size-4 shrink-0 transition-transform rtl:-scale-x-100',
                    allExpanded && 'rotate-90 rtl:-rotate-90',
                  )}
                  aria-hidden="true"
                />
                <span className="text-text-primary truncate text-sm">{countLabel}</span>
              </button>
              {/** Mounted only while expanded: an always-present wrapper left the
               *   container's divider stacked on its bottom border. */}
              {allExpanded && (
                <ul
                  id="skills-all-list"
                  className="divide-border-light border-border-light divide-y-[0.5px] border-t-[0.5px]"
                >
                  {availableSkills.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => onInfo(item)}
                        className={cn(
                          ROW,
                          // `transition-none` beats the global `all` transition, so
                          // the highlight lands on the frame the pointer enters.
                          'hover:bg-surface-secondary focus-visible:ring-focus-control w-full text-start transition-none focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
                        )}
                      >
                        <SkillIcon item={item} />
                        <span className="text-text-secondary truncate text-sm">{item.name}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {bodyMode !== SkillsScope.all && (
            <div className="flex flex-col gap-1.5">
              {/** Rows own their hover so the whole item highlights, not just the
               *   name. `has-[...]` drops it while the remove button is hovered,
               *   leaving only that button lit. */}
              {items.length > 0 && (
                <ul className="divide-border-light border-border-light divide-y-[0.5px] overflow-hidden rounded-lg border-[0.5px]">
                  {items.map((item) => (
                    <li
                      key={item.id}
                      className="hover:bg-surface-secondary flex items-center transition-colors has-[[data-skill-remove]:hover]:bg-transparent"
                    >
                      <button
                        type="button"
                        onClick={() => onInfo(item)}
                        className={cn(
                          ROW,
                          'focus-visible:ring-focus-control min-w-0 flex-1 text-start focus:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
                        )}
                      >
                        <SkillIcon item={item} />
                        <span className="text-text-primary truncate text-sm">{item.name}</span>
                      </button>
                      <button
                        type="button"
                        data-skill-remove=""
                        onClick={() => onRemove(item)}
                        aria-label={localize('com_ui_skills_remove', { name: item.name })}
                        className="text-text-secondary hover:bg-surface-tertiary hover:text-text-primary focus-visible:ring-focus-control me-2 flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus:outline-hidden focus-visible:ring-2"
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {items.length === 0 && (
                <EmptyState icon={SectionIcons.skills} title={localize('com_ui_skills_empty')} />
              )}
            </div>
          )}
        </div>
      </Collapse>
    </div>
  );
}
