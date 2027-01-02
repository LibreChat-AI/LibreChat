import { memo, useCallback, useId, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { getProviderName } from '@librechat/chat';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { BookmarkFilledIcon, BookmarkIcon } from '@radix-ui/react-icons';
import {
  EmptyState,
  TooltipAnchor,
  useMenuEscape,
  buttonVariants,
  disabledInkClasses,
  usePopoverZIndex,
  dropdownRowClasses,
} from '@librechat/client';
import {
  SearchX,
  Bookmark,
  Archive,
  ArrowDownAZ,
  ArrowUpDown,
  CalendarPlus,
  CalendarRange,
  Check,
  ChevronRight,
  Clock,
  Folder,
  ListFilter,
  MessagesSquare,
  Paperclip,
  Search,
  Share2,
  Plug,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import type { FocusEvent, ReactNode, RefObject } from 'react';
import type { ChatFilterStatus, ChatSortDirection, ChatSortField } from './chatFilters';
import type { TranslationKeys } from '~/hooks';
import type { DateRange } from './facets';
import {
  chatFilterCountAtom,
  chatFilterStatusAtom,
  chatFilterTagsAtom,
  chatSortAtom,
  DEFAULT_CHAT_SORT,
  isAlphabeticalSort,
  resetChatFiltersAtom,
  selectableBookmarks,
  setChatFilterStatusAtom,
  showProjectChatsAtom,
  sortFieldsFor,
  toggleChatFilterTagAtom,
} from './chatFilters';
import {
  createdRangeAtom,
  DATE_RANGE_OPTIONS,
  endpointFilterAtom,
  facetFilterCountAtom,
  hasAttachmentsAtom,
  resetFacetsAtom,
  selectableEndpoints,
  sharedOnlyAtom,
  toggleEndpointFilterAtom,
  updatedRangeAtom,
} from './facets';
import { useGetConversationTags, useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { useHasAccess, useLocalize, useProjectsAccess } from '~/hooks';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import MinimalIcon from '~/components/Endpoints/MinimalIcon';
import { canRetryError } from '~/hooks/useLoadFailure';
import { cn } from '~/utils';

const itemClassName = cn(dropdownRowClasses, 'select-none data-[active-item]:bg-surface-hover');

/** A property row: name on the left, its current value on the right, submenu behind it. */
const rowClassName = cn(itemClassName, 'aria-expanded:bg-surface-hover');

const groupLabelClassName = 'px-3 pb-1 pt-1.5 text-xs font-medium text-text-secondary md:px-2.5';

/** Keeps every row's label on the same x, checked or not. */
const CheckSlot = ({ checked }: { checked: boolean }) =>
  checked ? (
    <Check className="text-text-primary ms-auto size-4 shrink-0" aria-hidden="true" />
  ) : (
    <span className="ms-auto size-4 shrink-0" aria-hidden="true" />
  );

type ChoiceProps = {
  label: string;
  icon: ReactNode;
  checked: boolean;
  onSelect: () => void;
};

/** One exclusive choice. `hideOnClick` stays off: adjusting two facets in a row is
 *  the common case, and a menu that closes on the first click makes that four clicks. */
const Choice = ({ label, icon, checked, onSelect }: ChoiceProps) => (
  <Ariakit.MenuItem
    role="menuitemradio"
    aria-checked={checked}
    hideOnClick={false}
    onClick={onSelect}
    className={itemClassName}
  >
    <span className="text-text-secondary me-2 shrink-0" aria-hidden="true">
      {icon}
    </span>
    <span className="truncate">{label}</span>
    <CheckSlot checked={checked} />
  </Ariakit.MenuItem>
);

type ToggleProps = {
  label: string;
  icon: ReactNode;
  checked: boolean;
  onSelect: () => void;
  /** Still announced, so a screen reader hears the option and why it cannot be taken. */
  disabled?: boolean;
};

/** A facet that is simply on or off, so it needs no submenu of its own. */
const Toggle = ({ label, icon, checked, onSelect, disabled = false }: ToggleProps) => (
  <Ariakit.MenuItem
    role="menuitemcheckbox"
    aria-checked={checked}
    hideOnClick={false}
    onClick={onSelect}
    disabled={disabled}
    accessibleWhenDisabled={true}
    className={cn(itemClassName, 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50')}
  >
    <span className="text-text-secondary me-2 shrink-0" aria-hidden="true">
      {icon}
    </span>
    <span className="truncate">{label}</span>
    <CheckSlot checked={checked} />
  </Ariakit.MenuItem>
);

type PropertyRowProps = {
  icon: ReactNode;
  label: string;
  value: string;
  valueIcon?: ReactNode;
  testId?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
};

/**
 * Ariakit's non-modal `useMenu` leaves `autoFocusOnShow` enabled while a keyboard-opened
 * menu stays open and recomputes `initialFocusRef` whenever `renderedItems` changes (such
 * as `Reset` enabling after choosing a filter in a submenu, or an endpoint re-enabling
 * below the filter limit). That re-runs `useDialog`'s auto-focus effect and steals focus
 * back from the active item or open submenu. Clear `autoFocusOnShow` once initial focus
 * lands on a descendant inside the menu.
 */
function clearAutoFocusOnDescendantFocus(
  store: Ariakit.MenuStore,
  event: FocusEvent<HTMLDivElement>,
) {
  if (event.target !== event.currentTarget && store.getState().autoFocusOnShow) {
    store.setAutoFocusOnShow(false);
  }
}

/**
 * One facet of the list, collapsed to a single row that reads as a sentence:
 * "Sort: Updated". The choices live in the submenu, so the menu opens showing
 * what the list is doing rather than every option it could take.
 */
const PropertyRow = ({
  icon,
  label,
  value,
  valueIcon,
  testId,
  initialFocus,
  children,
}: PropertyRowProps) => {
  const zIndex = usePopoverZIndex();
  const submenuSide = inlineSide(useDirection(), 'end');
  const submenu = Ariakit.useMenuStore({ placement: `${submenuSide}-start`, focusLoop: true });
  const handleFocus = useCallback(
    (event: FocusEvent<HTMLDivElement>) => clearAutoFocusOnDescendantFocus(submenu, event),
    [submenu],
  );
  const handleEscape = useMenuEscape(submenu);

  return (
    <Ariakit.MenuProvider store={submenu}>
      <Ariakit.MenuButton
        render={<Ariakit.MenuItem />}
        data-testid={testId}
        className={rowClassName}
      >
        <span className="text-text-secondary me-2 shrink-0" aria-hidden="true">
          {icon}
        </span>
        <span className="shrink-0">{label}</span>
        <span className="text-text-secondary ms-auto flex min-w-0 items-center gap-1.5 ps-4">
          {valueIcon}
          <span className="truncate">{value}</span>
          <ChevronRight
            className="text-text-tertiary size-4 shrink-0 rtl:-scale-x-100"
            aria-hidden="true"
          />
        </span>
      </Ariakit.MenuButton>
      <Ariakit.Menu
        portal={true}
        gutter={4}
        shift={-8}
        overlap={true}
        unmountOnHide={true}
        initialFocus={initialFocus}
        onFocus={handleFocus}
        hideOnEscape={handleEscape}
        /** Portaled beside modal dialog layers, which disable pointer events on body. */
        className="popover-ui pointer-events-auto max-w-72 min-w-48"
        style={{ zIndex }}
      >
        {children}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
};

const STATUS_OPTIONS: Array<{ value: ChatFilterStatus; label: TranslationKeys; icon: ReactNode }> =
  [
    {
      value: 'active',
      label: 'com_ui_active_chats',
      icon: <MessagesSquare className="size-4" />,
    },
    { value: 'archived', label: 'com_nav_archived_chats', icon: <Archive className="size-4" /> },
  ];

const SORT_OPTIONS: Record<ChatSortField, { label: TranslationKeys; icon: ReactNode }> = {
  updatedAt: { label: 'com_ui_sort_updated', icon: <Clock className="size-4" /> },
  createdAt: { label: 'com_ui_sort_created', icon: <CalendarPlus className="size-4" /> },
  title: { label: 'com_ui_sort_title', icon: <ArrowDownAZ className="size-4" /> },
  archivedAt: { label: 'com_nav_archive_created_at', icon: <Archive className="size-4" /> },
};

const DirectionGlyph = ({ direction }: { direction: ChatSortDirection }) => (
  <span className="flex size-4 shrink-0 items-center justify-center text-xs" aria-hidden="true">
    {direction === 'asc' ? '↑' : '↓'}
  </span>
);

type ListStatusProps = {
  errorKey: TranslationKeys;
  loadingKey: TranslationKeys;
  testId: string;
  failed: boolean;
  fetching: boolean;
  canRetry?: boolean;
  onRetry: () => void;
};

/**
 * Stands in for a submenu's list until it arrives. Neither list is sure to be asked for again
 * on its own, so a failed first load would otherwise leave the submenu empty until a reload.
 * Retry stays mounted, disabled, while its request runs, so the keyboard focus it holds is
 * not dropped.
 */
const ListStatus = ({
  errorKey,
  loadingKey,
  testId,
  failed,
  fetching,
  canRetry = true,
  onRetry,
}: ListStatusProps) => {
  const localize = useLocalize();
  const loading = !failed || fetching;
  return (
    <>
      <Ariakit.MenuItem
        disabled={true}
        accessibleWhenDisabled={true}
        className={cn(itemClassName, 'text-text-secondary cursor-default')}
        data-testid={testId}
      >
        <span className="text-xs" aria-live="polite">
          {localize(loading ? loadingKey : errorKey)}
        </span>
      </Ariakit.MenuItem>
      {failed && canRetry && (
        <Ariakit.MenuItem
          hideOnClick={false}
          disabled={fetching}
          accessibleWhenDisabled={true}
          onClick={onRetry}
          className={cn(
            itemClassName,
            'aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
            disabledInkClasses,
          )}
        >
          <RotateCcw className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{localize('com_ui_retry')}</span>
        </Ariakit.MenuItem>
      )}
    </>
  );
};

/** Bookmarks are their own query and their own permission, so they mount with the
 *  open menu rather than with the sidebar. */
const BookmarkChoices = memo(() => {
  const localize = useLocalize();
  const tags = useAtomValue(chatFilterTagsAtom);
  const toggleTag = useSetAtom(toggleChatFilterTagAtom);
  const { data, error, isError, errorUpdatedAt, isFetching, refetch } = useGetConversationTags();
  /** A retry puts the query back to loading, so the last failure keeps this up until it answers. */
  const failed = data === undefined && (isError || errorUpdatedAt > 0);

  const bookmarks = useMemo(() => selectableBookmarks(data, tags), [data, tags]);

  const status = failed && (
    <ListStatus
      errorKey="com_ui_bookmarks_load_error"
      loadingKey="com_ui_loading"
      testId="chat-filter-bookmarks-status"
      failed={true}
      fetching={isFetching}
      canRetry={canRetryError(error)}
      onRetry={() => void refetch({ cancelRefetch: false })}
    />
  );

  /* The choices already made stay listed above a failure, so each can be switched off. */
  if (bookmarks.length === 0) {
    return (
      status || (
        <Ariakit.MenuItem
          disabled={true}
          className={cn(itemClassName, 'text-text-secondary cursor-default')}
        >
          <EmptyState icon={Bookmark} title={localize('com_ui_no_bookmarks_title')} />
        </Ariakit.MenuItem>
      )
    );
  }

  return (
    <>
      {bookmarks.map((bookmark) => {
        const checked = tags.includes(bookmark.tag);
        return (
          <Ariakit.MenuItem
            key={bookmark.tag}
            role="menuitemcheckbox"
            aria-checked={checked}
            hideOnClick={false}
            onClick={() => toggleTag(bookmark.tag)}
            className={itemClassName}
          >
            <span className="text-text-secondary me-2 shrink-0" aria-hidden="true">
              {checked ? (
                <BookmarkFilledIcon className="size-4" />
              ) : (
                <BookmarkIcon className="size-4" />
              )}
            </span>
            <span className="truncate">{bookmark.tag}</span>
            <span className="text-text-tertiary ms-auto shrink-0 text-xs tabular-nums">
              {bookmark.count}
            </span>
          </Ariakit.MenuItem>
        );
      })}
      {status}
    </>
  );
});

BookmarkChoices.displayName = 'BookmarkChoices';

/** One selectable value inside a facet, as the cross-category search sees it. */
type FilterOption = {
  id: string;
  label: string;
  checked: boolean;
  /** Multi-select facets render as checkboxes; a date window is one of a set. */
  multiple: boolean;
  icon: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
};

type DateFacetProps = {
  label: string;
  icon: ReactNode;
  value: DateRange;
  onSelect: (value: DateRange) => void;
};

/** Updated and Created take the same windows, so they are one component twice. */
const DateFacet = ({ label, icon, value, onSelect }: DateFacetProps) => {
  const localize = useLocalize();
  const selected = DATE_RANGE_OPTIONS.find((option) => option.value === value);

  return (
    <PropertyRow icon={icon} label={label} value={localize(selected?.label ?? 'com_ui_any_time')}>
      <Ariakit.MenuGroup>
        <Ariakit.MenuGroupLabel className={groupLabelClassName}>{label}</Ariakit.MenuGroupLabel>
        {DATE_RANGE_OPTIONS.map((option) => (
          <Choice
            key={option.value}
            label={localize(option.label)}
            icon={<CalendarRange className="size-4" />}
            checked={value === option.value}
            onSelect={() => onSelect(option.value)}
          />
        ))}
      </Ariakit.MenuGroup>
    </PropertyRow>
  );
};

/**
 * What the list route accepts in one request (`conversationList`). Past `maxEndpointFilters`
 * the request would be refused and the Chats section would show its error, so further
 * endpoints are offered disabled, as they are while the post-login config that carries the
 * limits is loading. A config that failed leaves the server's own validation as the only check.
 */
const useEndpointFilterLimit = (selectedCount: number) => {
  const { data: startupConfig, isLoading } = useGetStartupConfig();
  const limits = startupConfig?.conversationListLimits;
  const limit = limits?.maxEndpointFilters;
  return {
    limit,
    maxNameLength: limits?.maxEndpointNameLength,
    atLimit: isLoading || (limit != null && selectedCount >= limit),
  };
};

const EndpointLimitNote = ({ limit }: { limit: number }) => {
  const localize = useLocalize();
  return (
    <Ariakit.MenuItem
      disabled={true}
      accessibleWhenDisabled={true}
      className={cn(itemClassName, 'text-text-secondary cursor-default')}
    >
      <span className="text-xs">{localize('com_ui_endpoint_filter_limit', { count: limit })}</span>
    </Ariakit.MenuItem>
  );
};

/** The endpoints this deployment actually serves, named the way the rest of the app
 *  names them. A chat matches if it used any of the chosen ones. */
const EndpointFacet = memo(() => {
  const localize = useLocalize();
  const selected = useAtomValue(endpointFilterAtom);
  const toggleEndpoint = useSetAtom(toggleEndpointFilterAtom);
  const {
    data: endpointsConfig,
    error,
    errorUpdatedAt,
    isFetching,
    isInitialLoading,
    refetch,
  } = useGetEndpointsQuery();
  const { limit, maxNameLength, atLimit } = useEndpointFilterLimit(selected.length);
  /** A refetch without data puts the query back to `loading` and clears its error, so
   *  whether a load failed is read from when it last did. Cached endpoints are listed
   *  even when a later refetch failed. */
  const failed = errorUpdatedAt > 0;
  const pending = endpointsConfig == null && (failed || isInitialLoading);

  const endpoints = useMemo(
    () =>
      selectableEndpoints(endpointsConfig, selected, maxNameLength).map((endpoint) => ({
        value: endpoint,
        label: getProviderName(endpoint, localize),
      })),
    [endpointsConfig, localize, selected, maxNameLength],
  );

  const value = useMemo(() => {
    if (selected.length === 0) {
      return localize('com_ui_any');
    }
    if (selected.length === 1) {
      return getProviderName(selected[0], localize);
    }
    return localize('com_ui_selected_count', { count: selected.length });
  }, [localize, selected]);

  return (
    <PropertyRow
      icon={<Plug className="size-4" />}
      label={localize('com_ui_endpoint')}
      value={value}
    >
      <Ariakit.MenuGroup>
        <Ariakit.MenuGroupLabel className={groupLabelClassName}>
          {localize('com_ui_endpoint')}
        </Ariakit.MenuGroupLabel>
        {endpoints.map((endpoint) => (
          <Toggle
            key={endpoint.value}
            label={endpoint.label}
            icon={
              <MinimalIcon
                size={16}
                model={null}
                isCreatedByUser={false}
                endpoint={endpoint.value}
                endpointsConfig={endpointsConfig}
                className="size-4"
              />
            }
            checked={selected.includes(endpoint.value)}
            onSelect={() => toggleEndpoint(endpoint.value)}
            disabled={atLimit && !selected.includes(endpoint.value)}
          />
        ))}
        {pending && (
          <ListStatus
            errorKey="com_ui_endpoint_filter_load_error"
            loadingKey="com_ui_endpoint_filter_loading"
            testId="chat-filter-endpoints-status"
            failed={failed}
            fetching={isFetching}
            canRetry={canRetryError(error)}
            onRetry={() => void refetch({ cancelRefetch: false })}
          />
        )}
        {atLimit && limit != null && <EndpointLimitNote limit={limit} />}
      </Ariakit.MenuGroup>
    </PropertyRow>
  );
});

EndpointFacet.displayName = 'EndpointFacet';

/**
 * A facet list long enough to scan is long enough to search. The field owns focus
 * when the submenu opens, so typing narrows immediately, and ArrowDown hands the
 * keyboard back to the rows rather than stranding it in the input.
 */
const FacetSearch = ({
  value,
  onChange,
  inputRef,
}: {
  value: string;
  onChange: (next: string) => void;
  inputRef?: RefObject<HTMLInputElement>;
}) => {
  const localize = useLocalize();
  const menu = Ariakit.useMenuContext();
  const inputId = useId();

  return (
    <div className="px-1 pt-0.5 pb-1.5">
      <label className="sr-only" htmlFor={inputId}>
        {localize('com_ui_search_filters')}
      </label>
      <div className="text-text-secondary focus-within:text-text-primary flex items-center gap-2 rounded-lg px-1 transition-colors motion-reduce:transition-none">
        <Search className="size-4 shrink-0" aria-hidden="true" />
        <input
          id={inputId}
          ref={inputRef}
          type="text"
          value={value}
          autoComplete="off"
          placeholder={localize('com_ui_search_filters')}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown') {
              return;
            }
            event.preventDefault();
            menu?.move(menu.first());
          }}
          className="text-text-primary placeholder:text-text-tertiary w-full bg-transparent py-1 text-sm outline-hidden"
        />
      </div>
    </div>
  );
};

/**
 * Everything that narrows the list, one level in: bookmarks, the two date windows,
 * the endpoint a chat ran on, and the two flags. Keeping them here rather than at the
 * root is what lets the menu grow a facet without growing a screenful.
 */
const FilterFacets = ({
  showBookmarks,
  searchRef,
}: {
  showBookmarks: boolean;
  searchRef?: RefObject<HTMLInputElement>;
}) => {
  const localize = useLocalize();
  const [search, setSearch] = useState('');
  const updatedRange = useAtomValue(updatedRangeAtom);
  const createdRange = useAtomValue(createdRangeAtom);
  const hasAttachments = useAtomValue(hasAttachmentsAtom);
  const sharedOnly = useAtomValue(sharedOnlyAtom);
  const tags = useAtomValue(chatFilterTagsAtom);
  const facetCount = useAtomValue(facetFilterCountAtom);
  const selectedEndpoints = useAtomValue(endpointFilterAtom);
  const setUpdatedRange = useSetAtom(updatedRangeAtom);
  const setCreatedRange = useSetAtom(createdRangeAtom);
  const setHasAttachments = useSetAtom(hasAttachmentsAtom);
  const setSharedOnly = useSetAtom(sharedOnlyAtom);
  const setTags = useSetAtom(chatFilterTagsAtom);
  const toggleTag = useSetAtom(toggleChatFilterTagAtom);
  const toggleEndpoint = useSetAtom(toggleEndpointFilterAtom);
  const resetFacets = useSetAtom(resetFacetsAtom);

  /** Searching reaches into the categories, so both lists have to be here rather than
   *  inside the submenu that normally owns them. Both are cached queries. The bookmark
   *  one stays off without `BOOKMARKS:USE`, whose route would only answer 403. */
  const { data: bookmarkData } = useGetConversationTags({ enabled: showBookmarks });
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const { atLimit: endpointsAtLimit, maxNameLength: endpointNameLimit } = useEndpointFilterLimit(
    selectedEndpoints.length,
  );
  /** A deployment with sharing switched off has no shared chats to filter to. */
  const { data: startupConfig } = useGetStartupConfig();
  const showShared = startupConfig?.sharedLinksEnabled === true;

  const query = search.trim().toLowerCase();

  /**
   * Every value a person can filter by, flattened. A query matches an option by its own
   * name or by the name of the category it belongs to, so "endpoint" offers every
   * endpoint and "anthropic" offers the one.
   */
  const results = useMemo(() => {
    if (query === '') {
      return [];
    }

    const groups: Array<{ category: string; options: FilterOption[] }> = [];
    const collect = (category: string, options: FilterOption[]) => {
      const categoryMatches = category.toLowerCase().includes(query);
      const matched = categoryMatches
        ? options
        : options.filter((option) => option.label.toLowerCase().includes(query));
      if (matched.length > 0) {
        groups.push({ category, options: matched });
      }
    };

    if (showBookmarks) {
      collect(
        localize('com_ui_bookmarks'),
        selectableBookmarks(bookmarkData, tags).map((bookmark) => ({
          id: `bookmark:${bookmark.tag}`,
          label: bookmark.tag,
          checked: tags.includes(bookmark.tag),
          multiple: true,
          icon: tags.includes(bookmark.tag) ? <BookmarkFilledIcon /> : <BookmarkIcon />,
          onSelect: () => toggleTag(bookmark.tag),
        })),
      );
    }

    const dateOptions = (value: DateRange, onSelect: (next: DateRange) => void) =>
      DATE_RANGE_OPTIONS.map((option) => ({
        id: `${option.value}`,
        label: localize(option.label),
        checked: value === option.value,
        multiple: false,
        icon: <CalendarRange />,
        onSelect: () => onSelect(option.value),
      }));

    collect(
      localize('com_ui_sort_updated'),
      dateOptions(updatedRange, setUpdatedRange).map((option) => ({
        ...option,
        id: `updated:${option.id}`,
      })),
    );
    collect(
      localize('com_ui_sort_created'),
      dateOptions(createdRange, setCreatedRange).map((option) => ({
        ...option,
        id: `created:${option.id}`,
      })),
    );

    collect(
      localize('com_ui_endpoint'),
      selectableEndpoints(endpointsConfig, selectedEndpoints, endpointNameLimit).map(
        (endpoint) => ({
          id: `endpoint:${endpoint}`,
          label: getProviderName(endpoint, localize),
          checked: selectedEndpoints.includes(endpoint),
          disabled: endpointsAtLimit && !selectedEndpoints.includes(endpoint),
          multiple: true,
          icon: (
            <MinimalIcon
              size={16}
              model={null}
              isCreatedByUser={false}
              endpoint={endpoint}
              endpointsConfig={endpointsConfig}
              className="size-4"
            />
          ),
          onSelect: () => toggleEndpoint(endpoint),
        }),
      ),
    );

    /** A flag is its own category and its own single option. */
    collect(localize('com_ui_attachments'), [
      {
        id: 'has-attachments',
        label: localize('com_ui_has_attachments'),
        checked: hasAttachments,
        multiple: true,
        icon: <Paperclip />,
        onSelect: () => setHasAttachments(!hasAttachments),
      },
    ]);

    if (showShared) {
      collect(localize('com_ui_sharing'), [
        {
          id: 'shared-only',
          label: localize('com_ui_shared_only'),
          checked: sharedOnly,
          multiple: true,
          icon: <Share2 />,
          onSelect: () => setSharedOnly(!sharedOnly),
        },
      ]);
    }

    return groups;
  }, [
    query,
    showBookmarks,
    localize,
    bookmarkData,
    tags,
    toggleTag,
    updatedRange,
    setUpdatedRange,
    createdRange,
    setCreatedRange,
    endpointsConfig,
    selectedEndpoints,
    endpointsAtLimit,
    endpointNameLimit,
    toggleEndpoint,
    hasAttachments,
    setHasAttachments,
    showShared,
    sharedOnly,
    setSharedOnly,
  ]);

  const facets = [
    showBookmarks ? <BookmarkFacet key="bookmarks" /> : null,
    <DateFacet
      key="updated"
      label={localize('com_ui_sort_updated')}
      icon={<Clock className="size-4" />}
      value={updatedRange}
      onSelect={setUpdatedRange}
    />,
    <DateFacet
      key="created"
      label={localize('com_ui_sort_created')}
      icon={<CalendarPlus className="size-4" />}
      value={createdRange}
      onSelect={setCreatedRange}
    />,
    <EndpointFacet key="endpoint" />,
  ].filter(Boolean);

  const flags = [
    <Toggle
      key="attachments"
      label={localize('com_ui_has_attachments')}
      icon={<Paperclip className="size-4" />}
      checked={hasAttachments}
      onSelect={() => setHasAttachments(!hasAttachments)}
    />,
    showShared ? (
      <Toggle
        key="shared"
        label={localize('com_ui_shared_only')}
        icon={<Share2 className="size-4" />}
        checked={sharedOnly}
        onSelect={() => setSharedOnly(!sharedOnly)}
      />
    ) : null,
  ].filter(Boolean);

  /** The reset belongs to what this submenu owns: the facets and the bookmarks,
   *  not the sort and the view sitting a level up. */
  const narrowingCount = facetCount + (tags.length > 0 ? 1 : 0);
  const clearFilters = () => {
    resetFacets();
    setTags([]);
  };

  return (
    <>
      <FacetSearch value={search} onChange={setSearch} inputRef={searchRef} />

      {query === '' ? (
        <>
          {facets}
          <Ariakit.MenuSeparator className="border-border-medium my-1 h-px" />
          {flags}
        </>
      ) : (
        <>
          {results.map((group) => (
            <Ariakit.MenuGroup key={group.category}>
              <Ariakit.MenuGroupLabel className={groupLabelClassName}>
                {group.category}
              </Ariakit.MenuGroupLabel>
              {group.options.map((option) =>
                option.multiple ? (
                  <Toggle
                    key={option.id}
                    label={option.label}
                    icon={option.icon}
                    checked={option.checked}
                    onSelect={option.onSelect}
                    disabled={option.disabled}
                  />
                ) : (
                  <Choice
                    key={option.id}
                    label={option.label}
                    icon={option.icon}
                    checked={option.checked}
                    onSelect={option.onSelect}
                  />
                ),
              )}
            </Ariakit.MenuGroup>
          ))}
          {results.length === 0 && (
            <Ariakit.MenuItem
              disabled={true}
              className={cn(itemClassName, 'text-text-secondary cursor-default')}
            >
              <EmptyState icon={SearchX} title={localize('com_ui_no_results_found')} />
            </Ariakit.MenuItem>
          )}
        </>
      )}

      <Ariakit.MenuSeparator className="border-border-medium my-1 h-px" />
      <Ariakit.MenuItem
        hideOnClick={false}
        disabled={narrowingCount === 0}
        onClick={clearFilters}
        className={cn(itemClassName, 'text-text-secondary aria-disabled:opacity-50')}
        data-testid="chat-filter-reset"
      >
        <RotateCcw className="size-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{localize('com_ui_clear_filters')}</span>
      </Ariakit.MenuItem>
    </>
  );
};

/** Bookmarks keep their own row so the count of chosen tags stays visible one level up. */
const BookmarkFacet = () => {
  const localize = useLocalize();
  const tags = useAtomValue(chatFilterTagsAtom);

  /** One bookmark names itself; several are worth a count, none reads as "None". */
  const value = useMemo(() => {
    if (tags.length === 0) {
      return localize('com_ui_none');
    }
    if (tags.length === 1) {
      return tags[0];
    }
    return localize('com_ui_selected_count', { count: tags.length });
  }, [localize, tags]);

  return (
    <PropertyRow
      icon={<BookmarkIcon className="size-4" />}
      label={localize('com_ui_bookmarks')}
      value={value}
      testId="chat-filter-bookmarks"
    >
      <Ariakit.MenuGroup>
        <Ariakit.MenuGroupLabel className={groupLabelClassName}>
          {localize('com_ui_bookmarks')}
        </Ariakit.MenuGroupLabel>
        <BookmarkChoices />
      </Ariakit.MenuGroup>
    </PropertyRow>
  );
};

/**
 * Every way the chats list can be narrowed or reordered, in one menu beside the
 * Chats heading: which chats (active or archived), what orders them, and what they
 * must match. Each facet is a row carrying its current value, so the menu is read at
 * a glance and only the facet being changed expands.
 *
 * `surface` is the list it stands beside, which decides what there is to choose:
 * - `panel`, the side panel's Chats section: everything.
 * - `page`, the Chats page: its tabs choose between active and archived chats, and it lists
 *   project chats with the rest. The trigger is a bordered square in the search bar.
 * - `recents`, the short list in the page layout's menu: always the newest active chats, so
 *   only what they must match.
 */
const ChatFilterMenu = ({ surface = 'panel' }: { surface?: 'panel' | 'page' | 'recents' }) => {
  const field = surface === 'page';
  const showStatus = surface === 'panel';
  const showSort = surface !== 'recents';
  const localize = useLocalize();
  const menuId = useId();
  const zIndex = usePopoverZIndex();
  const facetSearchRef = useRef<HTMLInputElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const menuStore = Ariakit.useMenuStore({
    open: isOpen,
    setOpen: setIsOpen,
    placement: field ? 'bottom-start' : 'bottom-end',
    focusLoop: true,
  });
  const handleMenuFocus = useCallback(
    (event: FocusEvent<HTMLDivElement>) => clearAutoFocusOnDescendantFocus(menuStore, event),
    [menuStore],
  );
  const handleMenuEscape = useMenuEscape(menuStore);

  const status = useAtomValue(chatFilterStatusAtom);
  const sort = useAtomValue(chatSortAtom);
  const [tags, setTags] = useAtom(chatFilterTagsAtom);
  const listCount = useAtomValue(chatFilterCountAtom);
  const facetCount = useAtomValue(facetFilterCountAtom);
  const setStatus = useSetAtom(setChatFilterStatusAtom);
  const setSort = useSetAtom(chatSortAtom);
  const [showProjectChats, setShowProjectChats] = useAtom(showProjectChatsAtom);
  const resetFilters = useSetAtom(resetChatFiltersAtom);
  const resetAllFacets = useSetAtom(resetFacetsAtom);

  const hasAccessToBookmarks = useHasAccess({
    permissionType: PermissionTypes.BOOKMARKS,
    permission: Permissions.USE,
  });

  const { canUse: canUseProjects } = useProjectsAccess();

  const alphabetical = isAlphabeticalSort(sort.field);

  /** Ascending means A first for titles and oldest first for instants, so the same
   *  two values need two different pairs of labels. */
  const directionOptions = useMemo<Array<{ value: ChatSortDirection; label: string }>>(
    () =>
      alphabetical
        ? [
            { value: 'asc', label: localize('com_ui_sort_a_z') },
            { value: 'desc', label: localize('com_ui_sort_z_a') },
          ]
        : [
            { value: 'desc', label: localize('com_ui_sort_newest') },
            { value: 'asc', label: localize('com_ui_sort_oldest') },
          ],
    [alphabetical, localize],
  );

  const selectField = useCallback(
    (field: ChatSortField) => {
      /** Switching between an instant and a title keeps the direction's meaning rather
       *  than its value: newest-first reads as Z→A otherwise. */
      const keepsMeaning = isAlphabeticalSort(field) === isAlphabeticalSort(sort.field);
      const flipped = sort.direction === 'desc' ? 'asc' : 'desc';
      const direction = keepsMeaning ? sort.direction : flipped;
      setSort({ field, direction });
    },
    [setSort, sort.direction, sort.field],
  );

  const statusOption = STATUS_OPTIONS.find((option) => option.value === status);

  /** Bookmarks sit inside Filter now, so the row counts them alongside the rest. */
  const narrowingCount = facetCount + (tags.length > 0 ? 1 : 0);
  const filterValue =
    narrowingCount === 0
      ? localize('com_ui_none')
      : localize('com_ui_active_count', { count: narrowingCount });

  /** A choice without a row here belongs to another list, so it neither counts here nor resets
   *  with the rest. */
  const isSorted =
    sort.field !== DEFAULT_CHAT_SORT.field || sort.direction !== DEFAULT_CHAT_SORT.direction;
  const totalCount = showStatus
    ? listCount + facetCount
    : narrowingCount + (showSort && isSorted ? 1 : 0);

  /** The header's Reset undoes the whole menu, sort and view included; the one inside
   *  Filter clears only what that submenu owns. */
  const resetAll = useCallback(() => {
    resetAllFacets();
    if (showStatus) {
      resetFilters();
      return;
    }
    setTags([]);
    if (showSort) {
      setSort(DEFAULT_CHAT_SORT);
    }
  }, [resetAllFacets, resetFilters, setSort, setTags, showSort, showStatus]);

  const menuLabel = localize(showSort ? 'com_ui_filter_and_sort_chats' : 'com_ui_filter_chats');
  const triggerLabel =
    totalCount > 0 ? localize('com_ui_filters_active', { count: totalCount }) : menuLabel;

  return (
    <Ariakit.MenuProvider store={menuStore}>
      <TooltipAnchor
        description={menuLabel}
        render={
          <Ariakit.MenuButton
            id={`chat-filter-menu-button-${surface}`}
            aria-label={triggerLabel}
            aria-pressed={totalCount > 0}
            data-testid={showSort ? 'chat-filter-menu' : 'recents-filter-menu'}
            /** Matches the Projects heading's actions — it sits beside a section heading too. */
            className={cn(
              field
                ? buttonVariants({ variant: 'outline-toggle', size: 'icon-button-sm' })
                : buttonVariants({ variant: 'section-action', size: 'icon-xs' }),
              /** Active filters stay marked at rest, or the shortened list has no explanation. */
              !field &&
                totalCount === 0 &&
                'no-touch:opacity-0 no-touch:group-hover/section:opacity-100 no-touch:group-focus-within/section:opacity-100 no-touch:aria-expanded:opacity-100',
              'relative shrink-0',
              (isOpen || totalCount > 0) && 'bg-surface-active-alt text-text-primary',
            )}
          >
            <ListFilter aria-hidden="true" className="size-4" />
            {totalCount > 0 && (
              <span
                className="bg-text-primary absolute inset-e-0.5 top-0.5 size-1.5 rounded-full"
                aria-hidden="true"
              />
            )}
          </Ariakit.MenuButton>
        }
      />
      <Ariakit.Menu
        id={menuId}
        portal={true}
        gutter={8}
        unmountOnHide={true}
        onFocus={handleMenuFocus}
        hideOnEscape={handleMenuEscape}
        aria-label={menuLabel}
        initialFocus={showSort ? undefined : facetSearchRef}
        className="popover-ui pointer-events-auto max-w-80 min-w-60"
        /** Portaled beside modal dialog layers, which disable pointer events on body. */
        style={{ zIndex }}
      >
        {showSort ? (
          <>
            <div className="flex items-center justify-between gap-2 px-2 pt-0.5 pb-1.5">
              <span className="text-text-secondary text-xs font-medium">
                {localize('com_ui_chat_list')}
              </span>
              <Ariakit.MenuItem
                hideOnClick={false}
                disabled={totalCount === 0}
                onClick={resetAll}
                data-testid="chat-filter-reset-all"
                className={cn(
                  buttonVariants({ variant: 'ghost', size: 'xs' }),
                  'text-text-secondary cursor-pointer font-medium outline-hidden',
                  'aria-disabled:hover:text-text-secondary aria-disabled:opacity-50',
                  'theme-disabled:border-transparent theme-disabled:bg-transparent theme-disabled:hover:bg-transparent',
                  'data-[active-item]:bg-surface-hover data-[active-item]:text-text-primary',
                )}
              >
                {localize('com_ui_reset')}
              </Ariakit.MenuItem>
            </div>

            {showStatus && (
              <PropertyRow
                icon={<MessagesSquare className="size-4" />}
                label={localize('com_ui_show')}
                value={statusOption ? localize(statusOption.label) : ''}
                testId="chat-filter-show"
              >
                <Ariakit.MenuGroup>
                  <Ariakit.MenuGroupLabel className={groupLabelClassName}>
                    {localize('com_ui_show')}
                  </Ariakit.MenuGroupLabel>
                  {STATUS_OPTIONS.map((option) => (
                    <Choice
                      key={option.value}
                      label={localize(option.label)}
                      icon={option.icon}
                      checked={status === option.value}
                      onSelect={() => setStatus(option.value)}
                    />
                  ))}
                </Ariakit.MenuGroup>
              </PropertyRow>
            )}

            <PropertyRow
              icon={<ArrowUpDown className="size-4" />}
              label={localize('com_ui_sort')}
              value={localize(SORT_OPTIONS[sort.field].label)}
              valueIcon={<DirectionGlyph direction={sort.direction} />}
              testId="chat-filter-sort"
            >
              <Ariakit.MenuGroup>
                <Ariakit.MenuGroupLabel className={groupLabelClassName}>
                  {localize('com_ui_sort_chats_by')}
                </Ariakit.MenuGroupLabel>
                {sortFieldsFor(status).map((field) => (
                  <Choice
                    key={field}
                    label={localize(SORT_OPTIONS[field].label)}
                    icon={SORT_OPTIONS[field].icon}
                    checked={sort.field === field}
                    onSelect={() => selectField(field)}
                  />
                ))}
              </Ariakit.MenuGroup>

              <Ariakit.MenuSeparator className="border-border-medium my-1 h-px" />

              <Ariakit.MenuGroup>
                <Ariakit.MenuGroupLabel className={groupLabelClassName}>
                  {localize('com_ui_sort_order')}
                </Ariakit.MenuGroupLabel>
                {directionOptions.map((option) => (
                  <Choice
                    key={option.value}
                    label={option.label}
                    icon={<DirectionGlyph direction={option.value} />}
                    checked={sort.direction === option.value}
                    onSelect={() => setSort({ field: sort.field, direction: option.value })}
                  />
                ))}
              </Ariakit.MenuGroup>
            </PropertyRow>

            <PropertyRow
              icon={<SlidersHorizontal className="size-4" />}
              label={localize('com_ui_filter')}
              value={filterValue}
              testId="chat-filter-facets"
              initialFocus={facetSearchRef}
            >
              <FilterFacets showBookmarks={hasAccessToBookmarks} searchRef={facetSearchRef} />
            </PropertyRow>

            {/* The archive and search already list every chat, project or not. */}
            {showStatus && status === 'active' && canUseProjects && (
              <>
                <Ariakit.MenuSeparator className="border-border-medium my-1 h-px" />
                <Toggle
                  label={localize('com_ui_show_project_chats')}
                  icon={<Folder className="size-4" />}
                  checked={showProjectChats}
                  onSelect={() => setShowProjectChats(!showProjectChats)}
                />
              </>
            )}
          </>
        ) : (
          <FilterFacets showBookmarks={hasAccessToBookmarks} searchRef={facetSearchRef} />
        )}
      </Ariakit.Menu>
    </Ariakit.MenuProvider>
  );
};

export default memo(ChatFilterMenu);
