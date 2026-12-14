import React, { useCallback, useMemo } from 'react';
import { Search } from 'lucide-react';
import { isAgentsEndpoint, resolveLocalizedString } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import type { Endpoint, LocalizeFunction } from '~/common';
import { EndpointModelItem, VIRTUALIZE_THRESHOLD } from './EndpointModelItem';
import { CustomMenuItem as MenuItem, CustomMenuGroup } from '../CustomMenu';
import MarketplaceItem, { marketplaceSearchMatches } from './Marketplace';
import { modelSearchNames, shouldRenderEndpointOption } from '../utils';
import { useModelSelectorContext } from '../ModelSelectorContext';
import VirtualizedModelList from './VirtualizedModelList';
import { useLocale } from '~/Providers/LocaleContext';
import { getSpecAgentAvatarURL } from '~/utils';
import { SpecTooltip } from './ModelSpecItem';
import SelectedMark from './SelectedMark';
import { useFavorites } from '~/hooks';
import SpecIcon from './SpecIcon';

type SearchModel = { name: string; isGlobal?: boolean };

type SearchResult =
  | { kind: 'spec'; spec: TModelSpec }
  | {
      kind: 'models';
      endpoint: Endpoint;
      filteredModels: SearchModel[];
      showMarketplace: boolean;
    }
  | { kind: 'endpoint'; endpoint: Endpoint };

/**
 * Resolves the same selectable search entries that are rendered below and
 * counts only options, not endpoint headings. Keeping this as one pass makes
 * the ARIA offset and set size cover every option in the shared listbox.
 */
function prepareSearchResults(
  results: (TModelSpec | Endpoint)[],
  localize: LocalizeFunction,
  searchValue: string,
): SearchResult[] {
  const lowerQuery = searchValue.toLowerCase();

  return results.flatMap<SearchResult>((item): SearchResult[] => {
    if ('name' in item && 'label' in item) {
      return [{ kind: 'spec', spec: item as TModelSpec }];
    }

    const endpoint = item as Endpoint;
    if (!shouldRenderEndpointOption(endpoint)) {
      return [];
    }

    if (!endpoint.hasModels) {
      return [{ kind: 'endpoint', endpoint }];
    }

    const endpointMatches = endpoint.label.toLowerCase().includes(lowerQuery);
    const showMarketplace =
      endpoint.showMarketplace === true &&
      (endpointMatches || marketplaceSearchMatches(searchValue, localize));
    const models = endpoint.models ?? [];
    const filteredModels = endpointMatches
      ? models
      : models.filter((model) =>
          modelSearchNames(endpoint, model.name).some((name) =>
            name.toLowerCase().includes(lowerQuery),
          ),
        );

    if (!filteredModels.length && !showMarketplace) {
      return [];
    }

    return [{ kind: 'models', endpoint, filteredModels, showMarketplace }];
  });
}

function searchResultOptionCount(result: SearchResult): number {
  if (result.kind === 'spec' || result.kind === 'endpoint') {
    return 1;
  }
  return result.filteredModels.length + (result.showMarketplace ? 1 : 0);
}

/**
 * Renders search matches with the same row component as the endpoint list. The
 * virtualized branch only changes how many rows are mounted, not the row
 * affordances or selection/favorite behavior.
 */
function SearchModelRows({
  endpoint,
  filteredModels,
  precedingOptionCount,
  listboxSetSize,
  searchValue,
}: {
  endpoint: Endpoint;
  filteredModels: SearchModel[];
  precedingOptionCount: number;
  listboxSetSize: number;
  searchValue: string;
}) {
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

  const modelIds = useMemo(() => filteredModels.map((model) => model.name), [filteredModels]);
  const globalByName = useMemo(
    () => new Map(filteredModels.map((model) => [model.name, model.isGlobal ?? false])),
    [filteredModels],
  );

  if (filteredModels.length > VIRTUALIZE_THRESHOLD) {
    return (
      <VirtualizedModelList
        key={searchValue}
        endpoint={endpoint}
        modelIds={modelIds}
        globalByName={globalByName}
        isFavorite={isFavorite}
        onToggleFavorite={onToggleFavorite}
        precedingOptionCount={precedingOptionCount}
        listboxSetSize={listboxSetSize}
      />
    );
  }

  return modelIds.map((modelId, index) => (
    <EndpointModelItem
      key={`${endpoint.value}-${modelId}-search`}
      modelId={modelId}
      endpoint={endpoint}
      isGlobal={globalByName.get(modelId) ?? false}
      isFavorite={isFavorite(modelId)}
      onToggleFavorite={onToggleFavorite}
      posInSet={precedingOptionCount + index + 1}
      setSize={listboxSetSize}
    />
  ));
}

interface SearchResultsProps {
  results: (TModelSpec | Endpoint)[] | null;
  localize: LocalizeFunction;
  searchValue: string;
}

export function SearchResults({ results, localize, searchValue }: SearchResultsProps) {
  const lang = useLocale();
  const { selectedValues, handleSelectSpec, handleSelectEndpoint, endpointsConfig, agentsMap } =
    useModelSelectorContext();
  const { modelSpec: selectedSpec, endpoint: selectedEndpoint } = selectedValues;
  const preparedResults = useMemo(
    () => (results ? prepareSearchResults(results, localize, searchValue) : []),
    [results, localize, searchValue],
  );
  const listboxSetSize = preparedResults.reduce(
    (total, result) => total + searchResultOptionCount(result),
    0,
  );

  if (!results) {
    return null;
  }
  if (!results.length) {
    return (
      <>
        <div role="alert" aria-live="polite" className="sr-only">
          {localize('com_files_no_results')}
        </div>
        <div className="text-text-secondary flex cursor-default flex-col items-center gap-2 px-3 py-6 text-center text-sm">
          <Search className="size-5" aria-hidden="true" />
          <p dir="auto" className="max-w-full break-words">
            {localize('com_ui_no_models_match', { 0: searchValue })}
          </p>
        </div>
      </>
    );
  }

  let precedingOptionCount = 0;

  const renderResult = (result: SearchResult) => {
    const resultOffset = precedingOptionCount;
    precedingOptionCount += searchResultOptionCount(result);

    if (result.kind === 'spec') {
      const { spec } = result;
      const label = resolveLocalizedString(spec.label, lang, spec.name) || spec.name;
      const description =
        spec.description != null
          ? resolveLocalizedString(spec.description, lang, '') || undefined
          : undefined;
      return (
        <SpecTooltip
          key={spec.name}
          label={label}
          description={description}
          render={
            <MenuItem
              onClick={() => handleSelectSpec(spec)}
              aria-selected={selectedSpec === spec.name || undefined}
              aria-posinset={resultOffset + 1}
              aria-setsize={listboxSetSize}
              className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 text-sm"
            >
              <div className="flex w-full min-w-0 items-center gap-2 px-1 py-1">
                {(spec.showIconInMenu ?? true) && (
                  <div className="shrink-0">
                    <SpecIcon
                      currentSpec={spec}
                      endpointsConfig={endpointsConfig}
                      agentAvatarURL={getSpecAgentAvatarURL(spec, agentsMap)}
                    />
                  </div>
                )}
                <span data-overflow-target="" dir="auto" className="min-w-0 truncate">
                  {label}
                </span>
              </div>
              {selectedSpec === spec.name && <SelectedMark />}
            </MenuItem>
          }
        />
      );
    }

    if (result.kind === 'models') {
      const { endpoint, filteredModels, showMarketplace } = result;
      return (
        <CustomMenuGroup key={`endpoint-${endpoint.value}-search`} label={endpoint.label}>
          {showMarketplace && (
            <MarketplaceItem
              label={localize('com_agents_marketplace')}
              posInSet={resultOffset + 1}
              setSize={listboxSetSize}
            />
          )}
          <SearchModelRows
            endpoint={endpoint}
            filteredModels={filteredModels}
            precedingOptionCount={resultOffset + (showMarketplace ? 1 : 0)}
            listboxSetSize={listboxSetSize}
            searchValue={searchValue}
          />
        </CustomMenuGroup>
      );
    }

    const { endpoint } = result;
    const isEndpointSelected = !selectedSpec && selectedEndpoint === endpoint.value;
    return (
      <MenuItem
        key={`endpoint-${endpoint.value}-search-item`}
        onClick={() => handleSelectEndpoint(endpoint)}
        aria-selected={isEndpointSelected || undefined}
        aria-posinset={resultOffset + 1}
        aria-setsize={listboxSetSize}
        className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2 text-sm"
      >
        <div className="flex min-w-0 items-center gap-2 px-1 py-1">
          {endpoint.icon && (
            <div className="flex shrink-0 items-center justify-center" aria-hidden="true">
              {endpoint.icon}
            </div>
          )}
          <span dir="auto" className="min-w-0 truncate">
            {endpoint.label}
          </span>
        </div>
        {isEndpointSelected && <SelectedMark />}
      </MenuItem>
    );
  };

  /** Matching specs sit under Presets and matching endpoints without models under Providers,
   *  as in the unfiltered menu; each endpoint's matching models sit under its own name. */
  const sections: { kind: SearchResult['kind']; items: SearchResult[] }[] = [];
  for (const result of preparedResults) {
    const last = sections[sections.length - 1];
    if (result.kind !== 'models' && last?.kind === result.kind) {
      last.items.push(result);
    } else {
      sections.push({ kind: result.kind, items: [result] });
    }
  }

  return (
    <>
      <div role="alert" aria-live="polite" className="sr-only">
        {results.length === 1
          ? localize('com_files_result_found', { count: results.length })
          : localize('com_files_results_found', { count: results.length })}
      </div>
      {sections.map((section, index) => {
        if (section.kind === 'models') {
          return renderResult(section.items[0]);
        }
        return (
          <CustomMenuGroup
            key={`${section.kind}-${index}`}
            label={localize(section.kind === 'spec' ? 'com_ui_presets' : 'com_ui_providers')}
          >
            {section.items.map(renderResult)}
          </CustomMenuGroup>
        );
      })}
    </>
  );
}

export function renderSearchResults(
  results: (TModelSpec | Endpoint)[] | null,
  localize: LocalizeFunction,
  searchValue: string,
) {
  return (
    <SearchResults
      key={`search-results-${searchValue}`}
      results={results}
      localize={localize}
      searchValue={searchValue}
    />
  );
}
