import { useCallback, useMemo } from 'react';
import { KeyRound } from 'lucide-react';
import { Button, Skeleton } from '@librechat/client';
import { EModelEndpoint, isAgentsEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import type { Endpoint } from '~/common';
import { CustomMenu as Menu, CustomMenuItem as MenuItem, CustomMenuGroup } from '../CustomMenu';
import { renderEndpointModels, VIRTUALIZE_THRESHOLD } from './EndpointModelItem';
import MarketplaceItem, { marketplaceSearchMatches } from './Marketplace';
import { filterModels, shouldRenderEndpointOption } from '../utils';
import { useModelSelectorContext } from '../ModelSelectorContext';
import VirtualizedModelList from './VirtualizedModelList';
import { useFavorites, useLocalize } from '~/hooks';
import { ModelSpecItem } from './ModelSpecItem';
import SelectedMark from './SelectedMark';

interface EndpointItemProps {
  endpoint: Endpoint;
  endpointIndex: number;
}

/** Opens the key dialog for an endpoint that runs on the user's own key. A neutral outline
 *  chip in the row's trailing slot, so every row keeps the same layout with or without it. */
const SetKeyButton = ({
  endpoint,
  handleOpenKeyDialog,
}: {
  endpoint: Endpoint;
  handleOpenKeyDialog: (endpoint: EModelEndpoint, e: React.MouseEvent) => void;
}) => {
  const localize = useLocalize();
  const open = (e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    if (endpoint.value) {
      handleOpenKeyDialog(endpoint.value as EModelEndpoint, e as React.MouseEvent);
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      id={`endpoint-${endpoint.value}-settings`}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open(e);
        }
      }}
      aria-label={`${localize('com_endpoint_config_key')} ${endpoint.label}`}
      className="-my-1"
    >
      <KeyRound className="size-3.5 shrink-0" aria-hidden="true" />
      {localize('com_ui_set_key')}
    </Button>
  );
};

/** The bars of the placeholder rows, of uneven lengths like the names they stand for. */
const SKELETON_BARS = [
  <Skeleton key="0" className="h-2.5 w-28 rounded-full" />,
  <Skeleton key="1" className="h-2.5 w-22 rounded-full" />,
  <Skeleton key="2" className="h-2.5 w-34 rounded-full" />,
  <Skeleton key="3" className="h-2.5 w-25 rounded-full" />,
  <Skeleton key="4" className="h-2.5 w-20 rounded-full" />,
];

/** Placeholder rows while a list loads: the shape of the rows to come, not a spinner. */
export function SkeletonRows({ count = SKELETON_BARS.length }: { count?: number }) {
  const localize = useLocalize();
  return (
    <div role="status" aria-label={localize('com_ui_loading')} className="flex flex-col">
      {SKELETON_BARS.slice(0, count).map((bar) => (
        <div key={bar.key} className="flex h-9 items-center gap-2 px-3" aria-hidden="true">
          <Skeleton className="size-5 shrink-0 rounded-full" />
          {bar}
        </div>
      ))}
    </div>
  );
}

/**
 * Lazily-rendered content for an endpoint submenu. By extracting this into a
 * separate component, the expensive model-list rendering (and per-item hooks
 * such as MutationObservers in EndpointModelItem) only runs when the submenu
 * is actually mounted — which Ariakit defers via `unmountOnHide`.
 */
function EndpointMenuContent({
  endpoint,
  endpointIndex,
}: {
  endpoint: Endpoint;
  endpointIndex: number;
}) {
  const localize = useLocalize();
  const { agentsMap, modelSpecs, selectedValues, endpointSearchValues } = useModelSelectorContext();
  const { modelSpec: selectedSpec } = selectedValues;
  const searchValue = endpointSearchValues[endpoint.value] || '';

  const endpointSpecs = useMemo(() => {
    if (!modelSpecs || !modelSpecs.length) {
      return [];
    }
    return modelSpecs.filter((spec: TModelSpec) => spec.group === endpoint.value);
  }, [modelSpecs, endpoint.value]);

  const showMarketplace =
    endpoint.showMarketplace === true && marketplaceSearchMatches(searchValue, localize);

  if (endpoint.isLoading && !endpoint.models?.length) {
    return <SkeletonRows />;
  }

  if (endpoint.isUnavailable && !endpoint.models?.length && !endpointSpecs.length) {
    return (
      <>
        {/* The marketplace opens a page of its own, so a failed list does not take it away. */}
        {showMarketplace && <MarketplaceItem label={localize('com_agents_marketplace')} />}
        <div className="flex flex-col items-center gap-3 px-3 py-6 text-center">
          <p className="text-text-primary text-sm">{localize('com_ui_models_load_error')}</p>
          <MenuItem
            onClick={endpoint.onRetry}
            className="border-border-control w-auto justify-center rounded-lg border px-3 py-1.5 before:hidden"
          >
            {localize('com_ui_retry')}
          </MenuItem>
        </div>
      </>
    );
  }

  const filteredModels = searchValue
    ? filterModels(
        endpoint,
        (endpoint.models || []).map((model) => model.name),
        searchValue,
        agentsMap,
      )
    : null;
  const renderedModels = filteredModels ?? endpoint.models?.map((model) => model.name) ?? [];

  /**
   * Once the model list is windowed, the DOM no longer holds every option, so a screen
   * reader would infer position and total from the mounted slice alone. Declare them
   * explicitly across the whole listbox — mixing declared and inferred values within one
   * set is worse than either — and leave them off entirely when nothing is virtualized.
   */
  const precedingOptionCount = (showMarketplace ? 1 : 0) + endpointSpecs.length;
  const isVirtualized = renderedModels.length > VIRTUALIZE_THRESHOLD;
  const listboxSetSize = isVirtualized ? precedingOptionCount + renderedModels.length : undefined;

  return (
    <>
      {showMarketplace && (
        <MarketplaceItem
          label={localize('com_agents_marketplace')}
          posInSet={isVirtualized ? 1 : undefined}
          setSize={listboxSetSize}
        />
      )}
      {endpointSpecs.map((spec: TModelSpec, specIndex: number) => (
        <ModelSpecItem
          key={spec.name}
          spec={spec}
          isSelected={selectedSpec === spec.name}
          posInSet={isVirtualized ? (showMarketplace ? 1 : 0) + specIndex + 1 : undefined}
          setSize={listboxSetSize}
        />
      ))}
      {endpoint.isUnavailable && (
        <MenuItem onClick={endpoint.onRetry}>{localize('com_ui_retry')}</MenuItem>
      )}
      {endpoint.isLoading && endpoint.models != null && <SkeletonRows count={2} />}
      <EndpointModels
        endpoint={endpoint}
        renderedModels={renderedModels}
        endpointIndex={endpointIndex}
        searchValue={searchValue}
        precedingOptionCount={precedingOptionCount}
      />
    </>
  );
}

/**
 * Owns the model rows for one endpoint. `useFavorites` is called once here rather
 * than inside each row: it opens a jotai subscription, a React Query subscription
 * and a mutation per call site, which at agent-list scale was thousands of live
 * subscriptions for one dropdown.
 */
function EndpointModels({
  endpoint,
  renderedModels,
  endpointIndex,
  searchValue,
  precedingOptionCount,
}: {
  endpoint: Endpoint;
  renderedModels: string[];
  endpointIndex: number;
  searchValue: string;
  precedingOptionCount: number;
}) {
  const localize = useLocalize();
  const { isFavoriteModel, toggleFavoriteModel, isFavoriteAgent, toggleFavoriteAgent } =
    useFavorites();
  const isAgent = isAgentsEndpoint(endpoint.value);

  const isFavorite = useCallback(
    (modelId: string) =>
      isAgent ? isFavoriteAgent(modelId) : isFavoriteModel(modelId, endpoint.value),
    [isAgent, isFavoriteAgent, isFavoriteModel, endpoint.value],
  );
  const onToggleFavorite = useCallback(
    (modelId: string) => {
      if (isAgent) {
        toggleFavoriteAgent(modelId);
      } else {
        toggleFavoriteModel({ model: modelId, endpoint: endpoint.value });
      }
    },
    [isAgent, toggleFavoriteAgent, toggleFavoriteModel, endpoint.value],
  );

  const models = useMemo(() => endpoint.models ?? [], [endpoint.models]);
  const globalByName = useMemo(
    () => new Map(models.map((model) => [model.name, model.isGlobal ?? false])),
    [models],
  );

  /** Unfiltered, the endpoint's pinned rows lead under their own heading and leave the full
   *  list; a search shows one flat list of matches instead. */
  const pinned = searchValue ? [] : renderedModels.filter(isFavorite);
  const pinnedSet = new Set(pinned);
  const rest = pinned.length ? renderedModels.filter((id) => !pinnedSet.has(id)) : renderedModels;

  if (!renderedModels.length) {
    return null;
  }

  const list =
    renderedModels.length > VIRTUALIZE_THRESHOLD ? (
      /**
       * Keyed on the filter so a new result set starts at the top. `Grid` keeps its
       * scroll offset across prop changes and, when the row count shrinks, clamps it to
       * `totalRowsHeight - height` — the END of the shorter list. Without this a user who
       * scrolled deep and then searched would land on the tail matches, with only those
       * rows mounted and therefore reachable by keyboard.
       */
      <VirtualizedModelList
        key={searchValue}
        endpoint={endpoint}
        modelIds={rest}
        globalByName={globalByName}
        isFavorite={isFavorite}
        onToggleFavorite={onToggleFavorite}
        endpointIndex={endpointIndex}
        precedingOptionCount={precedingOptionCount + pinned.length}
        listboxSetSize={precedingOptionCount + renderedModels.length}
      />
    ) : (
      renderEndpointModels(endpoint, models, rest, endpointIndex, {
        isFavorite,
        onToggleFavorite,
      })
    );

  if (searchValue) {
    return list;
  }

  return (
    <>
      {pinned.length > 0 && (
        <CustomMenuGroup label={localize('com_ui_pinned')}>
          {renderEndpointModels(
            endpoint,
            models,
            pinned,
            endpointIndex,
            { isFavorite, onToggleFavorite },
            /* With the rest windowed, the list finds its entry by the row before it. */
            renderedModels.length > VIRTUALIZE_THRESHOLD
              ? {
                  offset: precedingOptionCount,
                  setSize: precedingOptionCount + renderedModels.length,
                }
              : undefined,
          )}
        </CustomMenuGroup>
      )}
      <CustomMenuGroup
        label={localize(isAgent ? 'com_ui_all_agents_count' : 'com_ui_all_models_count', {
          0: String(renderedModels.length),
        })}
      >
        {list}
      </CustomMenuGroup>
    </>
  );
}

export function EndpointItem({ endpoint, endpointIndex }: EndpointItemProps) {
  const localize = useLocalize();
  const {
    selectedValues,
    handleOpenKeyDialog,
    handleSelectEndpoint,
    endpointSearchValues,
    setEndpointSearchValue,
    endpointRequiresUserKey,
  } = useModelSelectorContext();
  const { endpoint: selectedEndpoint, modelSpec: selectedSpec } = selectedValues;

  const searchValue = endpointSearchValues[endpoint.value] || '';
  const isUserProvided = useMemo(
    () => endpointRequiresUserKey(endpoint.value),
    [endpointRequiresUserKey, endpoint.value],
  );

  const renderIconLabel = () => (
    <div className="flex min-w-0 items-center gap-2">
      {endpoint.icon && (
        <div className="flex shrink-0 items-center justify-center" aria-hidden="true">
          {endpoint.icon}
        </div>
      )}
      <span dir="auto" className="min-w-0 truncate">
        {endpoint.label}
      </span>
    </div>
  );

  const isEndpointSelected = !selectedSpec && selectedEndpoint === endpoint.value;

  if (!shouldRenderEndpointOption(endpoint)) {
    return null;
  }

  if (endpoint.hasModels) {
    const placeholder = localize('com_endpoint_search_var', { 0: endpoint.label });
    return (
      <Menu
        id={`endpoint-${endpoint.value}-menu`}
        key={`endpoint-${endpoint.value}-item`}
        searchValue={searchValue}
        onSearch={(value) => setEndpointSearchValue(endpoint.value, value)}
        combobox={<input />}
        comboboxLabel={placeholder}
        onClick={() => handleSelectEndpoint(endpoint)}
        label={
          <div className="group flex w-full min-w-0 items-center justify-between gap-1.5 py-1 text-sm">
            {renderIconLabel()}
            <div className="flex shrink-0 items-center gap-2">
              {isUserProvided && (
                <SetKeyButton endpoint={endpoint} handleOpenKeyDialog={handleOpenKeyDialog} />
              )}
              {isEndpointSelected && <SelectedMark />}
            </div>
          </div>
        }
      >
        <EndpointMenuContent endpoint={endpoint} endpointIndex={endpointIndex} />
      </Menu>
    );
  } else {
    return (
      <MenuItem
        id={`endpoint-${endpoint.value}-menu`}
        key={`endpoint-${endpoint.value}-item`}
        onClick={() => handleSelectEndpoint(endpoint)}
        aria-selected={isEndpointSelected || undefined}
        className="group flex w-full cursor-pointer items-center justify-between gap-1.5 py-2 text-sm"
      >
        {renderIconLabel()}
        <div className="flex shrink-0 items-center gap-2">
          {isUserProvided && (
            <SetKeyButton endpoint={endpoint} handleOpenKeyDialog={handleOpenKeyDialog} />
          )}
          {isEndpointSelected && <SelectedMark />}
        </div>
      </MenuItem>
    );
  }
}

export function renderEndpoints(mappedEndpoints: Endpoint[]) {
  return mappedEndpoints.map((endpoint, index) => (
    <EndpointItem
      endpoint={endpoint}
      endpointIndex={index}
      key={`endpoint-${endpoint.value}-${index}`}
    />
  ));
}
