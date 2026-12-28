import { resolveModelCatalogKey } from 'librechat-data-provider';

type ProviderOption = string | { value?: string | number | null };
type AgentSelection = { provider: string; model: string };

export function getAvailableModelSelection(model: string, models: readonly string[]): string {
  return models.includes(model) ? model : '';
}

export function getAvailableAgentSelection({
  provider,
  model,
  providers,
  models,
}: {
  provider: string;
  model: string;
  providers: readonly ProviderOption[];
  models: Record<string, string[] | undefined>;
}): AgentSelection {
  const providerExists =
    models[resolveModelCatalogKey(provider, models)] != null &&
    providers.some((option) =>
      typeof option === 'string' ? option === provider : option.value === provider,
    );

  if (!providerExists) {
    return { provider: '', model: '' };
  }

  return {
    provider,
    model: getAvailableModelSelection(
      model,
      models[resolveModelCatalogKey(provider, models)] ?? [],
    ),
  };
}

export function getInitialAgentSelection(
  storedSelection: AgentSelection,
  providerEndpoints: readonly string[],
  models: Record<string, string[] | undefined>,
): AgentSelection {
  if (storedSelection.provider || providerEndpoints.length !== 1) {
    return storedSelection;
  }

  const [provider] = providerEndpoints;
  const model = models[resolveModelCatalogKey(provider, models)]?.[0];
  return model ? { provider, model } : storedSelection;
}
