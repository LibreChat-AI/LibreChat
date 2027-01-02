import { useEffect, useMemo } from 'react';
import { useFormContext, useWatch } from 'react-hook-form';
import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type * as t from 'librechat-data-provider';
import type { AgentForm, StringOption } from '~/common';
import { pruneAgentModelParameters, resolveAgentParameterSettings } from './parameters';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { useModelReasoning } from '~/hooks/Endpoint/useModelReasoning';
import { useHasAccess } from '~/hooks';

/**
 * Keep the form's parameter names aligned with the selected provider.
 *
 * It is a hook rather than part of the parameters view because the model is chosen in the
 * form now, where that view may never be opened; the pruning has to follow the choice
 * wherever it is made.
 */
export default function useModelParameters() {
  const { control, setValue, getValues } = useFormContext<AgentForm>();

  const model = useWatch({ control, name: 'model' });
  const providerOption = useWatch({ control, name: 'provider' });
  const modelParameters = useWatch({ control, name: 'model_parameters' });
  const webSearch = modelParameters?.web_search;

  const provider = useMemo(() => {
    const value =
      typeof providerOption === 'string'
        ? providerOption
        : (providerOption as StringOption | undefined)?.value;
    return value ?? '';
  }, [providerOption]);

  const { data: endpointsConfig = {} } = useGetEndpointsQuery();
  const { data: startupConfig } = useGetStartupConfig();
  const { modelReasoning } = useModelReasoning(endpointsConfig, provider, model ?? '');

  const webSearchAllowed = useHasAccess({
    permissionType: PermissionTypes.WEB_SEARCH,
    permission: Permissions.USE,
  });

  const parameterSettings = useMemo(
    () =>
      resolveAgentParameterSettings({
        endpointsConfig,
        model: model ?? '',
        provider,
        startupConfig,
        webSearchAllowed,
        webSearch,
        modelReasoning,
      }),
    [endpointsConfig, model, modelReasoning, provider, startupConfig, webSearchAllowed, webSearch],
  );

  useEffect(() => {
    const currentParameters = getValues('model_parameters') ?? ({} as t.AgentModelParameters);
    const prunedParameters = pruneAgentModelParameters(
      currentParameters,
      parameterSettings,
      'draft',
    );
    if (prunedParameters === currentParameters) {
      return;
    }

    setValue('model_parameters', prunedParameters);
  }, [parameterSettings, getValues, setValue]);

  return {
    model,
    provider,
    modelParameters: useMemo(
      () => pruneAgentModelParameters(modelParameters, parameterSettings),
      [modelParameters, parameterSettings],
    ),
    endpointsConfig,
    startupConfig,
    parameterSettings,
    webSearchAllowed,
  };
}
