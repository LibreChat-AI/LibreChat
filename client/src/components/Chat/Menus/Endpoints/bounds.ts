import { isAgentsEndpoint } from 'librechat-data-provider';
import type { TAgentsMap, TModelSpec } from 'librechat-data-provider';
import type { Endpoint, SelectedValues } from '~/common';

export const TRIGGER_WIDTH_KEY = 'modelSelectorTriggerWidth';
export const MIN_TRIGGER_WIDTH = 56;
export const MAX_TRIGGER_WIDTH = 320;

export function clampTriggerWidth(width: number): number | null {
  if (!Number.isFinite(width) || width <= 0) {
    return null;
  }
  return Math.min(MAX_TRIGGER_WIDTH, Math.max(MIN_TRIGGER_WIDTH, Math.round(width)));
}

export function readTriggerWidth(): number | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    const raw = window.localStorage.getItem(TRIGGER_WIDTH_KEY);
    if (raw == null || raw === '') {
      return null;
    }
    return clampTriggerWidth(Number(raw));
  } catch {
    return null;
  }
}

export function writeTriggerWidth(width: number): void {
  const clamped = clampTriggerWidth(width);
  if (clamped == null) {
    return;
  }
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(TRIGGER_WIDTH_KEY, String(clamped));
  } catch {
    // Ignore storage quota/security errors.
  }
}

export interface SelectorResolutionInput {
  selectedValues: SelectedValues;
  chatSelection: SelectedValues;
  mappedEndpoints: Endpoint[];
  modelSpecs: TModelSpec[];
  agentsMap?: TAgentsMap;
  startupLoading: boolean;
  endpointsLoading: boolean;
  rolesFetching: boolean;
  /** Whether a models catalog the selection can come from is loading for the first time. */
  modelsFetching?: boolean;
  /** Whether the server has yet to answer for the selected agent. */
  agentPending?: boolean;
  routeConversationPending: boolean;
}

/**
 * Whether the chat header's model trigger is still settling its initial selection.
 * Returns `false` on empty deployments, query errors, model-less endpoints, and
 * background refetches once a concrete selection is already displayed.
 */
export function isModelSelectorResolving({
  selectedValues,
  chatSelection,
  mappedEndpoints,
  modelSpecs,
  agentsMap,
  startupLoading,
  endpointsLoading,
  rolesFetching,
  modelsFetching = false,
  agentPending = false,
  routeConversationPending,
}: SelectorResolutionInput): boolean {
  const endpoint = selectedValues.endpoint ?? '';
  const model = selectedValues.model ?? '';
  const modelSpec = selectedValues.modelSpec ?? '';
  const hasSelection = Boolean(endpoint || modelSpec);

  const chatEndpoint = chatSelection.endpoint ?? '';
  const chatModel = chatSelection.model ?? '';
  const chatSpec = chatSelection.modelSpec ?? '';

  /** Bridge the 150ms `useSelectorEffects` debounce while live conversation
   *  selection has not yet landed in `selectedValues`. */
  if (
    (chatSpec !== '' && chatSpec !== modelSpec) ||
    (chatEndpoint !== '' && chatEndpoint !== endpoint) ||
    (chatEndpoint !== '' && chatModel !== '' && chatModel !== model)
  ) {
    return true;
  }

  if (!hasSelection) {
    return (
      startupLoading ||
      endpointsLoading ||
      rolesFetching ||
      routeConversationPending ||
      (modelsFetching && mappedEndpoints.length > 0)
    );
  }

  if (modelSpec !== '') {
    const matchedSpec = modelSpecs.find((spec) => spec.name === modelSpec);
    if (!matchedSpec && startupLoading) {
      return true;
    }
    return false;
  }

  const matchedEndpoint = mappedEndpoints.find((entry) => entry.value === endpoint);
  if (!matchedEndpoint) {
    return endpointsLoading;
  }

  if (model === '') {
    return (
      matchedEndpoint.hasModels === true && (matchedEndpoint.isLoading === true || modelsFetching)
    );
  }

  if (isAgentsEndpoint(endpoint)) {
    const resolvedName = matchedEndpoint.agentNames?.[model] || agentsMap?.[model]?.name;
    if (!resolvedName && (matchedEndpoint.isLoading === true || agentPending)) {
      return true;
    }
  }

  return false;
}
