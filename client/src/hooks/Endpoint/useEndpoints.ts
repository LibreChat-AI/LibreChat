import React, { useMemo, useCallback } from 'react';
import { Feather } from 'lucide-react';
import { ProviderIcon } from '@librechat/client';
import { getProviderName, isUserProvidedEndpointConfig } from '@librechat/chat';
import {
  Permissions,
  EModelEndpoint,
  PermissionTypes,
  getEndpointField,
  getConfigDefaults,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TStartupConfig, ProviderId, Agent } from 'librechat-data-provider';
import type { AgentCatalogQueryResult } from '~/data-provider/Agents/queries';
import type { ProviderIconResolution } from './useProviderIcon';
import type { Endpoint } from '~/common';
import { ResolvedProviderIcon } from '~/components/Endpoints/ResolvedProviderIcon';
import { resolveProviderIcon, resolveFallbackProvider } from './useProviderIcon';
import { useModelCatalog, useGetEndpointsQuery } from '~/data-provider';
import { useHasAccess, useShowMarketplace } from '~/hooks';
import { canRetryError } from '~/hooks/useLoadFailure';
import useLocalize from '~/hooks/useLocalize';
import { mapEndpoints } from '~/utils';

const defaultInterface = getConfigDefaults().interface;

const artSize = 20;
const artClassName = 'text-text-primary shrink-0 icon-md';
const providerArtClassName = 'icon-md shrink-0';

/** With a model, provider art shows the model's maker when the endpoint only hosts it. */
export const createEndpointIcon = (
  endpoint: string,
  { provider, imageURL }: ProviderIconResolution,
  model?: string,
  fallbackProvider?: ProviderId | null,
): React.ReactNode => {
  if (endpoint === EModelEndpoint.agents) {
    return React.createElement(Feather, { size: artSize, className: artClassName });
  }

  if (imageURL != null) {
    return React.createElement(ResolvedProviderIcon, {
      provider,
      fallbackProvider,
      imageURL,
      model,
      size: artSize,
      alt: endpoint ? `${endpoint} Icon` : '',
      className: artClassName,
    });
  }

  return React.createElement(ProviderIcon, {
    provider,
    model,
    size: artSize,
    className: providerArtClassName,
  });
};

export const useEndpoints = ({
  agents,
  agentsQuery,
  endpointsConfig,
  startupConfig,
  only,
}: {
  agents?: Agent[] | null;
  agentsQuery?: Pick<
    AgentCatalogQueryResult<Agent[]>,
    'isLoading' | 'isError' | 'isFetching' | 'hasNextPage' | 'refetch'
  > & { error?: unknown };
  endpointsConfig: TEndpointsConfig;
  startupConfig: TStartupConfig | undefined;
  /** A host that stores its own endpoint, such as the agent builder, lists exactly these: what
   *  the chat's model menu hides (`modelSelect`, `addedEndpoints`) does not limit it. */
  only?: readonly string[];
}) => {
  const localize = useLocalize();
  const modelsQuery = useModelCatalog(undefined, only ? { endpoints: only } : undefined);
  const { data: endpoints = [] } = useGetEndpointsQuery({ select: mapEndpoints });
  const interfaceConfig = startupConfig?.interface ?? defaultInterface;
  const includedEndpoints = useMemo(
    () => new Set(startupConfig?.modelSpecs?.addedEndpoints ?? []),
    [startupConfig?.modelSpecs?.addedEndpoints],
  );

  const hasAgentAccess = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const showAgentMarketplace = useShowMarketplace();

  const filteredEndpoints = useMemo(() => {
    if (only) {
      return endpoints.filter((ep) => only.includes(ep));
    }
    if (!interfaceConfig.modelSelect) {
      return [];
    }
    const result: EModelEndpoint[] = [];
    for (let i = 0; i < endpoints.length; i++) {
      if (endpoints[i] === EModelEndpoint.agents && !hasAgentAccess) {
        continue;
      }
      if (includedEndpoints.size > 0 && !includedEndpoints.has(endpoints[i])) {
        continue;
      }
      result.push(endpoints[i]);
    }

    return result;
  }, [endpoints, hasAgentAccess, includedEndpoints, interfaceConfig.modelSelect, only]);

  const endpointRequiresUserKey = useCallback(
    (ep: string) => {
      return isUserProvidedEndpointConfig(endpointsConfig?.[ep]);
    },
    [endpointsConfig],
  );

  const mappedEndpoints: Endpoint[] = useMemo(() => {
    return filteredEndpoints.reduce<Endpoint[]>((acc, ep) => {
      let query:
        | {
            isLoading: boolean;
            isError: boolean;
            isFetching?: boolean;
            error?: unknown;
            refetch: (options?: { cancelRefetch?: boolean }) => unknown;
          }
        | undefined = modelsQuery.endpointQueries[ep];
      if (ep === EModelEndpoint.agents) query = agentsQuery;
      const isLoading =
        query?.isLoading ??
        (ep === EModelEndpoint.agents ? agents == null : modelsQuery.data[ep] === undefined);
      const isUnavailable = query?.isError ?? false;
      const canRetry = query != null && canRetryError(query.error);
      const isBlocked = getEndpointField(endpointsConfig, ep, 'addressBlocked') === true;
      const modelLabels = getEndpointField(endpointsConfig, ep, 'modelLabels');
      const hasModels =
        !isBlocked &&
        (isLoading ||
          isUnavailable ||
          (ep === EModelEndpoint.agents &&
            ((agents?.length ?? 0) > 0 ||
              showAgentMarketplace ||
              agentsQuery?.hasNextPage === true)) ||
          (ep !== EModelEndpoint.agents && (modelsQuery.data[ep]?.length ?? 0) > 0));

      if (ep === EModelEndpoint.agents && !hasModels) {
        return acc;
      }

      // Base result object with formatted default icon
      const result: Endpoint = {
        value: ep,
        label: getProviderName(ep, localize),
        hasModels,
        isLoading,
        isUnavailable,
        ...(isBlocked && { isBlocked }),
        onRetry:
          query != null && canRetry
            ? () => {
                if (query.isFetching) {
                  return;
                }
                void query.refetch({ cancelRefetch: false });
              }
            : undefined,
        modelLabels,
        icon: createEndpointIcon(
          ep,
          resolveProviderIcon({ endpoint: ep, endpointsConfig }),
          undefined,
          resolveFallbackProvider({ endpoint: ep, endpointsConfig }),
        ),
      };

      if (ep === EModelEndpoint.agents && showAgentMarketplace) {
        result.showMarketplace = true;
        result.searchAliases = ['agent marketplace', 'marketplace'];
      }

      if (ep === EModelEndpoint.agents && (agents?.length ?? 0) > 0) {
        result.models = agents?.map((agent) => ({
          name: agent.id,
          isGlobal: agent.isPublic ?? false,
        }));
        result.agentNames = agents?.reduce((acc, agent) => {
          acc[agent.id] = agent.name || '';
          return acc;
        }, {});
        result.modelIcons = agents?.reduce((acc, agent) => {
          acc[agent.id] = agent?.avatar?.filepath;
          return acc;
        }, {});
      } else if (ep !== EModelEndpoint.agents && !isBlocked && modelsQuery.data[ep] !== undefined) {
        result.models = modelsQuery.data?.[ep]?.map((model) => ({
          name: model,
          isGlobal: false,
        }));
      }

      acc.push(result);
      return acc;
    }, []);
  }, [
    agents,
    agentsQuery,
    endpointsConfig,
    filteredEndpoints,
    localize,
    modelsQuery.data,
    modelsQuery.endpointQueries,
    showAgentMarketplace,
  ]);

  return {
    mappedEndpoints,
    endpointRequiresUserKey,
  };
};

export default useEndpoints;
