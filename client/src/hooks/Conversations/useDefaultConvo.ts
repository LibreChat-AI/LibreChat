import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { QueryKeys, excludedKeys, getDefaultParamsEndpoint } from 'librechat-data-provider';
import type {
  TEndpointsConfig,
  TModelsConfig,
  TConversation,
  TPreset,
} from 'librechat-data-provider';
import { getDefaultEndpoint, buildDefaultConvo } from '~/utils';
import { useGetEndpointsQuery } from '~/data-provider';

type TDefaultConvo = {
  conversation: Partial<TConversation>;
  preset?: Partial<TPreset> | null;
  cleanInput?: boolean;
  cleanOutput?: boolean;
};

const exceptions = new Set(['spec', 'iconURL']);

function clearOptions(conversation: Partial<TConversation>) {
  for (const key in conversation) {
    if (excludedKeys.has(key) && !exceptions.has(key)) {
      continue;
    }
    if (conversation[key] == null) {
      continue;
    }
    conversation[key] = undefined;
  }
}

const useDefaultConvo = () => {
  const { data: endpointsConfig = {} as TEndpointsConfig } = useGetEndpointsQuery();
  const queryClient = useQueryClient();

  const getDefaultConversation = useCallback(
    ({ conversation: _convo, preset, cleanInput, cleanOutput }: TDefaultConvo) => {
      const endpoint = getDefaultEndpoint({
        convoSetup: preset as TPreset,
        endpointsConfig,
      });

      const models = queryClient.getQueryData<TModelsConfig>([QueryKeys.models, endpoint])?.[
        endpoint ?? ''
      ];
      const conversation = { ..._convo };
      if (cleanInput === true) {
        clearOptions(conversation);
      }

      const defaultParamsEndpoint = getDefaultParamsEndpoint(endpointsConfig, endpoint);

      const defaultConvo = buildDefaultConvo({
        conversation: conversation as TConversation,
        endpoint,
        lastConversationSetup: preset as TConversation,
        models,
        defaultParamsEndpoint,
      });

      if (!cleanOutput) {
        return defaultConvo;
      }

      clearOptions(defaultConvo);

      return defaultConvo;
    },
    [endpointsConfig, queryClient],
  );

  return getDefaultConversation;
};

export default useDefaultConvo;
