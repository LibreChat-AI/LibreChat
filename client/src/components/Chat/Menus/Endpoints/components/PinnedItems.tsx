import { useCallback } from 'react';
import { isAgentsEndpoint } from 'librechat-data-provider';
import type { TModelSpec } from 'librechat-data-provider';
import type { Favorite } from '~/store/favorites';
import type { Endpoint } from '~/common';
import { useModelSelectorContext } from '../ModelSelectorContext';
import { EndpointModelItem } from './EndpointModelItem';
import { useFavorites, useLocalize } from '~/hooks';
import { CustomMenuGroup } from '../CustomMenu';
import { ModelSpecItem } from './ModelSpecItem';

type PinnedRow =
  | { kind: 'spec'; key: string; spec: TModelSpec }
  | { kind: 'model'; key: string; endpoint: Endpoint; modelId: string; isAgent: boolean };

/**
 * Resolves the user's pins (the same favorites the sidebar shows) against what this picker
 * offers, in pin order. A pin whose endpoint, model, agent or spec is not offered here is left
 * out rather than shown as a row that cannot be picked.
 */
export function resolvePinnedRows(
  favorites: Favorite[],
  endpoints: Endpoint[],
  specs: TModelSpec[],
): PinnedRow[] {
  const rows: PinnedRow[] = [];
  const agents = endpoints.find((endpoint) => isAgentsEndpoint(endpoint.value));
  for (const favorite of favorites) {
    if (favorite.spec) {
      const spec = specs.find((item) => item.name === favorite.spec);
      if (spec) {
        rows.push({ kind: 'spec', key: `spec-${spec.name}`, spec });
      }
      continue;
    }
    if (favorite.agentId) {
      const offered = agents?.models?.some((model) => model.name === favorite.agentId);
      if (agents && offered) {
        rows.push({
          kind: 'model',
          key: `agent-${favorite.agentId}`,
          endpoint: agents,
          modelId: favorite.agentId,
          isAgent: true,
        });
      }
      continue;
    }
    if (!favorite.model || !favorite.endpoint) {
      continue;
    }
    const endpoint = endpoints.find((item) => item.value === favorite.endpoint);
    const offered = endpoint?.models?.some((model) => model.name === favorite.model);
    if (endpoint && endpoint.hasModels && offered) {
      rows.push({
        kind: 'model',
        key: `model-${endpoint.value}-${favorite.model}`,
        endpoint,
        modelId: favorite.model,
        isAgent: false,
      });
    }
  }
  return rows;
}

/** The picker's first section: everything the user pinned, one click away. */
export function PinnedItems() {
  const localize = useLocalize();
  const { mappedEndpoints, modelSpecs, selectedValues } = useModelSelectorContext();
  const { favorites, toggleFavoriteAgent, toggleFavoriteModel } = useFavorites();
  const rows = resolvePinnedRows(favorites, mappedEndpoints ?? [], modelSpecs ?? []);

  const onToggle = useCallback(
    (endpoint: Endpoint) => (modelId: string) => {
      if (isAgentsEndpoint(endpoint.value)) {
        toggleFavoriteAgent(modelId);
      } else {
        toggleFavoriteModel({ model: modelId, endpoint: endpoint.value });
      }
    },
    [toggleFavoriteAgent, toggleFavoriteModel],
  );

  if (!rows.length) {
    return null;
  }

  return (
    <CustomMenuGroup label={localize('com_ui_pinned')}>
      {rows.map((row) =>
        row.kind === 'spec' ? (
          <ModelSpecItem
            key={row.key}
            spec={row.spec}
            quietPin
            isSelected={selectedValues.modelSpec === row.spec.name}
          />
        ) : (
          <EndpointModelItem
            key={row.key}
            modelId={row.modelId}
            endpoint={row.endpoint}
            isFavorite
            quietPin
            detail={row.endpoint.label}
            onToggleFavorite={onToggle(row.endpoint)}
            isGlobal={
              row.endpoint.models?.find((model) => model.name === row.modelId)?.isGlobal ?? false
            }
          />
        ),
      )}
    </CustomMenuGroup>
  );
}
