import { useMemo } from 'react';
import { Alert } from '@librechat/client';
import { presetSettings, getSettingsKeys, applyModelAwareDefaults } from 'librechat-data-provider';
import type { SettingDefinition } from 'librechat-data-provider';
import type { TModelSelectProps } from '~/common';
import { webSearchSwitchesCustomEndpoint } from '~/components/SidePanel/Parameters/routing';
import { componentMapping } from '~/components/SidePanel/Parameters/components';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { useModelReasoning } from '~/hooks/Endpoint/useModelReasoning';
import { getModelLabel } from '~/utils';
import { useLocalize } from '~/hooks';

export default function OpenAISettings({
  conversation,
  setOption,
  models,
  modelLabels,
  readonly,
}: TModelSelectProps) {
  const localize = useLocalize();
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const { data: startupConfig } = useGetStartupConfig();
  const { modelReasoning } = useModelReasoning(
    endpointsConfig,
    conversation?.endpoint ?? '',
    conversation?.model ?? '',
  );
  const parameters = useMemo(() => {
    const [combinedKey, endpointKey] = getSettingsKeys(
      conversation?.endpointType ?? conversation?.endpoint ?? '',
      conversation?.model ?? '',
    );
    const paramsKey =
      endpointsConfig?.[conversation?.endpoint ?? '']?.customParams?.defaultParamsEndpoint ??
      endpointKey;
    // Bedrock model keys have columns but no matching custom preset schema.
    const columns = paramsKey.startsWith('bedrock-') ? endpointKey : paramsKey;
    const settings =
      presetSettings[combinedKey] ?? presetSettings[columns] ?? presetSettings[endpointKey];
    if (!settings) {
      return undefined;
    }
    return {
      col1: applyModelAwareDefaults(
        settings.col1,
        paramsKey,
        conversation?.model ?? undefined,
        endpointsConfig?.[conversation?.endpoint ?? '']?.responsesApiRouting,
        modelReasoning,
        conversation?.web_search,
      ),
      col2: applyModelAwareDefaults(
        settings.col2,
        paramsKey,
        conversation?.model ?? undefined,
        endpointsConfig?.[conversation?.endpoint ?? '']?.responsesApiRouting,
        modelReasoning,
        conversation?.web_search,
      ),
    };
  }, [conversation, endpointsConfig, modelReasoning]);

  const webSearchUsesResponsesApi = webSearchSwitchesCustomEndpoint({
    provider: conversation?.endpoint,
    endpointType: conversation?.endpointType,
    model: conversation?.model,
    endpointsConfig,
    startupConfig,
    values: conversation,
  });

  if (!parameters) {
    return null;
  }

  const renderComponent = (setting: SettingDefinition | undefined) => {
    if (!setting) {
      return null;
    }
    const Component = componentMapping[setting.component];
    if (!Component) {
      return null;
    }
    const { key, default: defaultValue, ...rest } = setting;

    const props = {
      settingKey: key,
      defaultValue,
      ...rest,
      readonly,
      setOption,
      conversation,
    };

    if (key === 'model') {
      return (
        <Component
          key={key}
          {...props}
          options={models}
          items={models.map((model) => ({
            label: getModelLabel(modelLabels, model) ?? model,
            value: model,
          }))}
        />
      );
    }

    if (key === 'web_search') {
      return (
        <div key={key} className="flex flex-col gap-2">
          <Component {...props} />
          {webSearchUsesResponsesApi && (
            <Alert variant="info" role="status">
              {localize('com_ui_web_search_uses_responses_api')}
            </Alert>
          )}
        </div>
      );
    }

    return <Component key={key} {...props} />;
  };

  return (
    <div className="h-auto max-w-full overflow-x-hidden p-3">
      <div className="grid grid-cols-1 gap-6 md:grid-cols-5">
        <div className="flex flex-col gap-6 md:col-span-3">
          {parameters.col1.map(renderComponent)}
        </div>
        <div className="flex flex-col gap-6 md:col-span-2">
          {parameters.col2.map(renderComponent)}
        </div>
      </div>
    </div>
  );
}
