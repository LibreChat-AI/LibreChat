import React from 'react';
import { Bot } from 'lucide-react';
import { isAgentsEndpoint, isAssistantsEndpoint } from 'librechat-data-provider';
import type {
  Agent,
  TModelSpec,
  TAgentsMap,
  TAssistantsMap,
  LocalizedString,
  TEndpointsConfig,
} from 'librechat-data-provider';
import type { useLocalize, useLocalizedConfig } from '~/hooks';
import SelectedModelAvatar from '~/components/Chat/Menus/Endpoints/components/SelectedModelAvatar';
import { resolveProviderIcon, resolveFallbackProvider } from '~/hooks/Endpoint/useProviderIcon';
import SpecIcon from '~/components/Chat/Menus/Endpoints/components/SpecIcon';
import { createEndpointIcon } from '~/hooks/Endpoint/useEndpoints';
import { getModelLabel, getSpecAgentAvatarURL } from '~/utils';
import { Endpoint, SelectedValues } from '~/common';

type NamedEndpoint = Pick<Endpoint, 'value' | 'agentNames' | 'assistantNames' | 'modelLabels'>;

/**
 * The name to show for a model, or `undefined` when it has none and should
 * render its own id, so each caller keeps its own fallback.
 *
 * Agents and assistants carry names from their records. Every other endpoint may
 * declare `modelLabels`, a display-only map from model id to label; the id stays
 * what is selected, stored and sent upstream.
 */
export function getModelName(
  endpoint: NamedEndpoint | null,
  modelId: string | null,
): string | undefined {
  if (!endpoint || !modelId) {
    return undefined;
  }

  let names = endpoint.modelLabels;
  if (isAgentsEndpoint(endpoint.value)) {
    names = endpoint.agentNames;
  } else if (isAssistantsEndpoint(endpoint.value)) {
    names = endpoint.assistantNames;
  }

  return getModelLabel(names, modelId);
}

/**
 * The strings a model can be found by. A declared label is additive (labelling
 * a model never makes its id unsearchable), while an agent or assistant name
 * replaces the id on screen and so is searched in its place.
 */
export function modelSearchNames(endpoint: NamedEndpoint, modelId: string): string[] {
  if (!isAgentsEndpoint(endpoint.value) && !isAssistantsEndpoint(endpoint.value)) {
    const label = getModelLabel(endpoint.modelLabels, modelId);
    if (label) {
      return [label, modelId];
    }
  }
  return [getModelName(endpoint, modelId) ?? modelId];
}

export function filterItems<
  T extends {
    label: LocalizedString;
    name?: string;
    value?: string;
    hasModels?: boolean;
    models?: Array<{ name: string; isGlobal?: boolean }>;
    modelLabels?: Record<string, string>;
    searchAliases?: string[];
    showMarketplace?: boolean;
  },
>(
  items: T[],
  searchValue: string,
  agentsMap: TAgentsMap | undefined,
  assistantsMap: TAssistantsMap | undefined,
  localize?: ReturnType<typeof useLocalize>,
): T[] | null {
  const searchTermLower = searchValue.trim().toLowerCase();
  if (!searchTermLower) {
    return null;
  }

  return items.filter((item) => {
    if (!shouldRenderEndpointOption(item)) {
      return false;
    }

    const labelMatches =
      typeof item.label === 'string'
        ? item.label.toLowerCase().includes(searchTermLower)
        : item.label != null &&
          typeof item.label === 'object' &&
          Object.values(item.label).some(
            (v) => typeof v === 'string' && v.toLowerCase().includes(searchTermLower),
          );

    const itemMatches =
      labelMatches ||
      (item.name && item.name.toLowerCase().includes(searchTermLower)) ||
      (item.value && item.value.toLowerCase().includes(searchTermLower)) ||
      item.searchAliases?.some((alias) => alias.toLowerCase().includes(searchTermLower)) ||
      (item.showMarketplace === true &&
        localize != null &&
        [localize('com_agents_marketplace'), localize('com_ui_marketplace')].some((label) =>
          label.toLowerCase().includes(searchTermLower),
        ));

    if (itemMatches) {
      return true;
    }

    if (item.models && item.models.length > 0) {
      return item.models.some((modelId) => {
        if (modelId.name.toLowerCase().includes(searchTermLower)) {
          return true;
        }

        /* A declared label is additive; the id above stays searchable. */
        if (!isAgentsEndpoint(item.value) && !isAssistantsEndpoint(item.value)) {
          const label = getModelLabel(item.modelLabels, modelId.name);
          if (label?.toLowerCase().includes(searchTermLower)) {
            return true;
          }
        }

        if (isAgentsEndpoint(item.value) && agentsMap && modelId.name in agentsMap) {
          const agentName = agentsMap[modelId.name]?.name;
          return typeof agentName === 'string' && agentName.toLowerCase().includes(searchTermLower);
        }

        if (isAssistantsEndpoint(item.value) && assistantsMap) {
          const endpoint = item.value ?? '';
          const assistant = assistantsMap[endpoint][modelId.name];
          if (assistant && typeof assistant.name === 'string') {
            return assistant.name.toLowerCase().includes(searchTermLower);
          }
          return false;
        }

        return false;
      });
    }

    return false;
  });
}

type SelectorAgentsFilter = { editableOnly: boolean; pinnedAgentIds: Set<string> };

/**
 * Agents for the model selector. With the marketplace on, the selector lists only the agents
 * the user can edit; agents they pinned stay in the list as well, so a pinned shared agent can
 * be picked from the selector and not only from the sidebar.
 */
export function filterSelectorAgents(agents: Agent[], filter: SelectorAgentsFilter): Agent[];
export function filterSelectorAgents(
  agents: Agent[] | undefined,
  filter: SelectorAgentsFilter,
): Agent[] | undefined;
export function filterSelectorAgents(
  agents: Agent[] | undefined,
  { editableOnly, pinnedAgentIds }: SelectorAgentsFilter,
): Agent[] | undefined {
  if (!editableOnly) {
    return agents;
  }
  return agents?.filter((agent) => agent.isEditable !== false || pinnedAgentIds.has(agent.id));
}

export function shouldRenderEndpointOption(endpoint: {
  value?: string;
  hasModels?: boolean;
}): boolean {
  return !isAgentsEndpoint(endpoint.value) || endpoint.hasModels === true;
}

export function filterModels(
  endpoint: Endpoint,
  models: string[],
  searchValue: string,
  agentsMap: TAgentsMap | undefined,
  assistantsMap: TAssistantsMap | undefined,
): string[] {
  const searchTermLower = searchValue.trim().toLowerCase();
  if (!searchTermLower) {
    return models;
  }

  return models.filter((modelId) => {
    /* A declared label is additive; the id below stays searchable. */
    if (!isAgentsEndpoint(endpoint.value) && !isAssistantsEndpoint(endpoint.value)) {
      const label = getModelLabel(endpoint.modelLabels, modelId);
      if (label?.toLowerCase().includes(searchTermLower)) {
        return true;
      }
    }

    let modelName = modelId;

    if (isAgentsEndpoint(endpoint.value) && agentsMap && agentsMap[modelId]) {
      modelName = agentsMap[modelId]?.name || modelId;
    } else if (
      isAssistantsEndpoint(endpoint.value) &&
      assistantsMap &&
      assistantsMap[endpoint.value]
    ) {
      const assistant = assistantsMap[endpoint.value][modelId];
      modelName =
        typeof assistant.name === 'string' && assistant.name ? (assistant.name as string) : modelId;
    }

    return modelName.toLowerCase().includes(searchTermLower);
  });
}

export function getSelectedIcon({
  mappedEndpoints,
  selectedValues,
  modelSpecs,
  endpointsConfig,
  agentsMap,
}: {
  mappedEndpoints: Endpoint[];
  selectedValues: SelectedValues;
  modelSpecs: TModelSpec[];
  endpointsConfig: TEndpointsConfig;
  agentsMap?: TAgentsMap;
}): React.ReactNode | null {
  const { endpoint, model, modelSpec } = selectedValues;

  if (modelSpec) {
    const spec = modelSpecs.find((s) => s.name === modelSpec);
    if (!spec) {
      return null;
    }
    const { showIconInHeader = true } = spec;
    if (!showIconInHeader) {
      return null;
    }
    return React.createElement(SpecIcon, {
      currentSpec: spec,
      endpointsConfig,
      agentAvatarURL: getSpecAgentAvatarURL(spec, agentsMap),
    });
  }

  if (endpoint && model) {
    const selectedEndpoint = mappedEndpoints.find((e) => e.value === endpoint);
    if (!selectedEndpoint) {
      return null;
    }

    const fallbackIcon = selectedEndpoint.icon
      ? createEndpointIcon(
          endpoint,
          resolveProviderIcon({ endpoint, endpointsConfig }),
          model,
          resolveFallbackProvider({ endpoint, endpointsConfig }),
        )
      : React.createElement(Bot, {
          size: 20,
          className: 'icon-md shrink-0 text-text-primary',
        });

    if (selectedEndpoint.modelIcons?.[model]) {
      return React.createElement(SelectedModelAvatar, {
        src: selectedEndpoint.modelIcons[model],
        fallback: fallbackIcon,
      });
    }

    return fallbackIcon;
  }

  if (endpoint) {
    const selectedEndpoint = mappedEndpoints.find((e) => e.value === endpoint);
    return selectedEndpoint?.icon || null;
  }

  return null;
}

export const getDisplayValue = ({
  localize,
  getLocalizedValue,
  mappedEndpoints,
  selectedValues,
  modelSpecs,
  agentsMap,
}: {
  localize: ReturnType<typeof useLocalize>;
  getLocalizedValue?: ReturnType<typeof useLocalizedConfig>;
  selectedValues: SelectedValues;
  mappedEndpoints: Endpoint[];
  modelSpecs: TModelSpec[];
  agentsMap?: TAgentsMap;
}) => {
  if (selectedValues.modelSpec) {
    const spec = modelSpecs.find((s) => s.name === selectedValues.modelSpec);
    if (!spec) {
      return localize('com_ui_select_model');
    }
    let label: string;
    if (getLocalizedValue) {
      label = getLocalizedValue(spec.label, spec.name);
    } else if (typeof spec.label === 'string') {
      label = spec.label;
    } else {
      label = spec.label?.['en'] || Object.values(spec.label ?? {})[0] || spec.name;
    }
    return label || spec.name || localize('com_ui_select_model');
  }

  if (selectedValues.model && selectedValues.endpoint) {
    const endpoint = mappedEndpoints.find((e) => e.value === selectedValues.endpoint);
    if (!endpoint) {
      return localize('com_ui_select_model');
    }

    const name = getModelName(endpoint, selectedValues.model);
    if (name != null) {
      return name;
    }

    if (isAgentsEndpoint(endpoint.value) && agentsMap) {
      return agentsMap[selectedValues.model]?.name || selectedValues.model;
    }

    return selectedValues.model;
  }

  if (selectedValues.endpoint) {
    const endpoint = mappedEndpoints.find((e) => e.value === selectedValues.endpoint);
    return endpoint?.label || localize('com_ui_select_model');
  }

  return localize('com_ui_select_model');
};
