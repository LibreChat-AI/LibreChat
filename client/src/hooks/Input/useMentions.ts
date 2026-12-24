import { useMemo } from 'react';
import { getProviderName } from '@librechat/chat';
import {
  Permissions,
  PermissionBits,
  EModelEndpoint,
  PermissionTypes,
  isAgentsEndpoint,
  getConfigDefaults,
  getEndpointField,
  resolveLocalizedString,
  resolveModelSpecEndpoint,
} from 'librechat-data-provider';
import type { ComponentProps, ReactNode } from 'react';
import type { MentionOption } from '~/common';
import {
  useModelCatalog,
  useGetPresetsQuery,
  useGetEndpointsQuery,
  useListAgentsQuery,
  useGetStartupConfig,
} from '~/data-provider';
import { mapEndpoints, getModelLabel, getPresetTitle } from '~/utils';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { useCatalogReady } from '~/hooks/useCatalogWarmup';
import { EndpointIcon } from '~/components/Endpoints';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { useAuthContext } from '~/hooks/AuthContext';
import { filterMentionEndpoints } from './mentions';
import useModelSpecs from '~/hooks/Agents/specs';
import useLocalize from '~/hooks/useLocalize';
import { insertUserName } from '~/utils/name';

/** An entry of the `@` list. Entries are many and few are on screen, so an entry says what its icon
 *  shows and the icon itself is built when the entry is drawn. */
export type SwitchOption = MentionOption & {
  id: string;
  label: string;
  face?: Pick<ComponentProps<typeof EndpointIcon>, 'conversation' | 'containerClassName'>;
};

const defaultInterface = getConfigDefaults().interface;

export default function useMentions() {
  const { lang } = useChatSettings();
  const localize = useLocalize();
  const { user } = useAuthContext();
  const viewerName = user?.name;
  const agentsReady = useCatalogReady('agents');
  const hasAgentAccess = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });

  const { data: presets, isLoading: isLoadingPresets } = useGetPresetsQuery();
  const { data: modelsConfig, isLoading: isLoadingModels } = useModelCatalog();
  const { data: startupConfig, isLoading: isLoadingStartup } = useGetStartupConfig();
  const { data: endpointsConfig, isLoading: isLoadingEndpoints } = useGetEndpointsQuery();
  const { data: endpoints = [] } = useGetEndpointsQuery({
    select: mapEndpoints,
  });
  const interfaceConfig = useMemo(
    () => startupConfig?.interface ?? defaultInterface,
    [startupConfig?.interface],
  );
  const includedEndpoints = useMemo(
    () => new Set(startupConfig?.modelSpecs?.addedEndpoints ?? []),
    [startupConfig?.modelSpecs?.addedEndpoints],
  );
  const validEndpoints = useMemo(
    () =>
      filterMentionEndpoints({
        endpoints,
        includedEndpoints,
        hasAgentAccess,
      }),
    [endpoints, includedEndpoints, hasAgentAccess],
  );
  const validEndpointSet = useMemo(() => new Set(validEndpoints), [validEndpoints]);
  const agentQueryEnabled =
    hasAgentAccess &&
    interfaceConfig.modelSelect === true &&
    (includedEndpoints.size === 0 || includedEndpoints.has(EModelEndpoint.agents));
  const agentsQuery = useListAgentsQuery(
    { requiredPermission: PermissionBits.VIEW },
    {
      enabled: agentQueryEnabled && agentsReady,
      select: (res) => {
        const { data } = res;
        return data.map(({ id, name, avatar }) => ({
          id: `agent:${id}`,
          value: id,
          label: name ?? '',
          type: EModelEndpoint.agents,
          face: {
            conversation: {
              agent_id: id,
              endpoint: EModelEndpoint.agents,
              iconURL: avatar?.filepath,
            },
            containerClassName: 'avatar-stroke overflow-hidden rounded-full',
          },
        }));
      },
    },
  );
  const agentsList = agentsQuery.data ?? null;
  const modelSpecs = useModelSpecs(startupConfig);

  /** Keeps an entry's icon, so redrawing the list while typing leaves the icons alone. */
  const icon = useMemo(() => {
    const built = new WeakMap<SwitchOption, ReactNode>();
    return (option: SwitchOption): ReactNode => {
      if (!option.face) {
        return undefined;
      }
      if (!built.has(option)) {
        built.set(
          option,
          EndpointIcon({ ...option.face, endpointsConfig, context: 'menu-item', size: 20 }),
        );
      }
      return built.get(option);
    };
  }, [endpointsConfig]);

  const options: SwitchOption[] = useMemo(() => {
    const modelOptions = validEndpoints.flatMap((endpoint) => {
      if (isAgentsEndpoint(endpoint)) {
        return [];
      }

      if (interfaceConfig.modelSelect !== true) {
        return [];
      }

      const modelLabels = getEndpointField(endpointsConfig, endpoint, 'modelLabels');
      const models = (modelsConfig?.[endpoint] ?? []).map((model) => ({
        id: `model:${endpoint}:${model}`,
        value: model,
        label: getModelLabel(modelLabels, model) ?? model,
        endpoint,
        type: 'model' as const,
        face: { conversation: { endpoint, model } },
      }));
      return models;
    });

    const mentions = [
      ...(modelSpecs.length > 0 ? modelSpecs : []).map((modelSpec) => ({
        id: `spec:${modelSpec.name}`,
        value: modelSpec.name,
        label: resolveLocalizedString(modelSpec.label, lang, modelSpec.name) || modelSpec.name,
        description:
          modelSpec.description != null
            ? insertUserName(resolveLocalizedString(modelSpec.description, lang, ''), viewerName) ||
              undefined
            : undefined,
        face: {
          conversation: {
            ...modelSpec.preset,
            endpoint: resolveModelSpecEndpoint(modelSpec) ?? null,
            iconURL: modelSpec.iconURL,
          },
        },
        type: 'modelSpec' as const,
      })),
      ...(interfaceConfig.modelSelect === true ? validEndpoints : []).map((endpoint) => ({
        id: `endpoint:${endpoint}`,
        value: endpoint,
        label: getProviderName(endpoint, localize),
        type: 'endpoint' as const,
        face: { conversation: { endpoint } },
      })),
      ...(interfaceConfig.modelSelect === true && validEndpointSet.has(EModelEndpoint.agents)
        ? (agentsList ?? [])
        : []),
      ...((interfaceConfig.modelSelect === true && interfaceConfig.presets === true
        ? presets
        : []
      )?.map((preset, index) => {
        const modelLabels = getEndpointField(endpointsConfig, preset.endpoint, 'modelLabels');
        const value = preset.presetId ?? `preset-${index}`;
        return {
          id: `preset:${value}`,
          value,
          label: preset.title ?? preset.modelLabel ?? preset.chatGptLabel ?? '',
          description: getPresetTitle(preset, true, getModelLabel(modelLabels, preset.model)),
          face: {
            conversation: preset,
            containerClassName: 'avatar-stroke overflow-hidden rounded-full',
          },
          type: 'preset' as const,
        };
      }) ?? []),
      ...modelOptions,
    ];

    return mentions;
  }, [
    presets,
    modelSpecs,
    agentsList,
    modelsConfig,
    validEndpoints,
    validEndpointSet,
    endpointsConfig,
    lang,
    localize,
    viewerName,
    interfaceConfig.presets,
    interfaceConfig.modelSelect,
  ]);

  const isLoading =
    options.length === 0 &&
    (isLoadingPresets ||
      isLoadingModels ||
      isLoadingStartup ||
      isLoadingEndpoints ||
      (agentQueryEnabled && agentsQuery.isLoading));

  return {
    icon,
    options,
    presets,
    isLoading,
    modelSpecs,
    agentsList,
    agentsQuery,
    modelsConfig,
    endpointsConfig,
  };
}
