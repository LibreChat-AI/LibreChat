import React, { useMemo, useState, useEffect, useCallback } from 'react';
import keyBy from 'lodash/keyBy';
import { RotateCcw } from 'lucide-react';
import { Alert, Button } from '@librechat/client';
import {
  excludedKeys,
  paramSettings,
  getSettingsKeys,
  getEndpointField,
  SettingDefinition,
  tConvoUpdateSchema,
  applyModelAwareDefaults,
  normalizeEndpointName,
  resolveDropParamsUIKeys,
} from 'librechat-data-provider';
import type { TPreset } from 'librechat-data-provider';
import { useGetEndpointsQuery, useGetStartupConfig } from '~/data-provider';
import { useModelReasoning } from '~/hooks/Endpoint/useModelReasoning';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useChatContext, useLiveAnnouncer } from '~/Providers';
import { SaveAsPresetDialog } from '~/components/Endpoints';
import { webSearchSwitchesCustomEndpoint } from './routing';
import { useSetIndexOptions, useLocalize } from '~/hooks';
import { groupParameters, hasControl } from './groups';
import { componentMapping } from './components';
import Sections, { Section } from './Sections';
import { logger, cn } from '~/utils';

export default function Parameters() {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { data: startupConfig } = useGetStartupConfig();
  const { conversation, setConversation } = useChatContext();
  const { announcePolite } = useLiveAnnouncer();
  const { setOption } = useSetIndexOptions();

  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [preset, setPreset] = useState<TPreset | null>(null);
  /** Bumped on every reset; used as a key so the spin animation replays */
  const [resetCount, setResetCount] = useState(0);

  const { data: endpointsConfig = {} } = useGetEndpointsQuery();
  const provider = conversation?.endpoint ?? '';
  const model = conversation?.model ?? '';
  const webSearch = conversation?.web_search;
  const { modelReasoning } = useModelReasoning(endpointsConfig, provider, model);

  const bedrockRegions = useMemo(() => {
    return endpointsConfig?.[conversation?.endpoint ?? '']?.availableRegions ?? [];
  }, [endpointsConfig, conversation?.endpoint]);

  const endpointType = useMemo(
    () => getEndpointField(endpointsConfig, conversation?.endpoint, 'type'),
    [conversation?.endpoint, endpointsConfig],
  );

  const { parameters, overriddenEndpointKey, overriddenParamsMap } = useMemo(() => {
    const customParams = endpointsConfig[provider]?.customParams ?? {};
    const [combinedKey, endpointKey] = getSettingsKeys(endpointType ?? provider, model);
    const overriddenEndpointKey = customParams.defaultParamsEndpoint ?? endpointKey;
    const dropParamsMap = startupConfig?.endpointsDropParamsMap;
    const dropParamsEntry =
      dropParamsMap?.[provider] ?? dropParamsMap?.[normalizeEndpointName(provider)];
    const resolvedDropParams = Array.isArray(dropParamsEntry)
      ? dropParamsEntry
      : dropParamsEntry?.[model];
    const dropParamsSet = resolveDropParamsUIKeys(
      Array.isArray(resolvedDropParams) ? resolvedDropParams : undefined,
      overriddenEndpointKey,
    );
    const defaultParams = paramSettings[combinedKey] ?? paramSettings[overriddenEndpointKey] ?? [];
    const overriddenParams = endpointsConfig[provider]?.customParams?.paramDefinitions ?? [];
    const overriddenParamsMap = keyBy(overriddenParams, 'key');
    /** Model visibility must not determine which stored settings survive pruning.
     * Explicit administrator drops still remove a key from both sets. */
    const parameters = defaultParams.filter(
      (param) => param != null && !dropParamsSet.has(param.key),
    );
    return { parameters, overriddenEndpointKey, overriddenParamsMap };
  }, [endpointType, endpointsConfig, model, provider, startupConfig]);

  const routing = endpointsConfig[provider]?.responsesApiRouting;
  const visibleParameters = useMemo(
    () =>
      applyModelAwareDefaults(
        parameters,
        overriddenEndpointKey,
        model,
        routing,
        modelReasoning,
        webSearch,
      ).map((param) => (overriddenParamsMap[param.key] as SettingDefinition) ?? param),
    [
      parameters,
      overriddenEndpointKey,
      model,
      routing,
      modelReasoning,
      webSearch,
      overriddenParamsMap,
    ],
  );

  useEffect(() => {
    if (!parameters) {
      return;
    }

    const paramKeys = new Set(
      parameters.filter((setting) => setting != null).map((setting) => setting.key),
    );
    setConversation((prev) => {
      if (!prev) {
        return prev;
      }

      const updatedConversation = { ...prev };

      const conversationKeys = Object.keys(updatedConversation);
      const updatedKeys: string[] = [];
      conversationKeys.forEach((key) => {
        if (paramKeys.has(key)) {
          return;
        }

        if (excludedKeys.has(key)) {
          return;
        }

        if (prev[key] != null) {
          updatedKeys.push(key);
          delete updatedConversation[key];
        }
      });

      if (updatedKeys.length === 0) {
        return prev;
      }

      logger.log('parameters', 'parameters effect, updated keys:', updatedKeys);

      return updatedConversation;
    });
  }, [parameters, setConversation]);

  const resetParameters = useCallback(() => {
    setConversation((prev) => {
      if (!prev) {
        return prev;
      }

      const updatedConversation = { ...prev };
      const resetKeys: string[] = [];

      Object.keys(updatedConversation).forEach((key) => {
        if (excludedKeys.has(key)) {
          return;
        }

        if (updatedConversation[key] !== undefined) {
          resetKeys.push(key);
          delete updatedConversation[key];
        }
      });

      logger.log('parameters', 'parameters reset, affected keys:', resetKeys);
      return updatedConversation;
    });

    announcePolite({ message: localize('com_ui_model_parameters_reset'), isStatus: true });

    setResetCount((count) => count + 1);
  }, [setConversation, announcePolite, localize]);

  /** Region choices come from the deployment, so they are filled in before grouping,
   *  and a control left with nothing to render is dropped there too: a section is
   *  built only from controls that show something. */
  const sections = useMemo(
    () =>
      groupParameters(
        visibleParameters
          .map((setting) =>
            setting.key === 'region' && bedrockRegions.length > 0
              ? { ...setting, options: bedrockRegions }
              : setting,
          )
          .filter((setting) => componentMapping[setting.component] != null && hasControl(setting)),
      ),
    [visibleParameters, bedrockRegions],
  );

  const openDialog = useCallback(() => {
    const newPreset = tConvoUpdateSchema.parse({
      ...conversation,
    }) as TPreset;
    setPreset(newPreset);
    setIsDialogOpen(true);
  }, [conversation]);

  if (!parameters) {
    return null;
  }

  const webSearchUsesResponsesApi = webSearchSwitchesCustomEndpoint({
    provider,
    endpointType,
    model,
    endpointsConfig,
    startupConfig,
    values: conversation,
    webSearchVisible: visibleParameters.some((setting) => setting.key === 'web_search'),
  });
  const webSearchNotice = webSearchUsesResponsesApi ? (
    <Alert variant="info" role="status">
      {localize('com_ui_web_search_uses_responses_api')}
    </Alert>
  ) : undefined;

  /** A page takes the width it is given instead of the sidebar's column. It scrolls on its
   *  own, because only the sidebar host does that for a panel, and it opts out of the
   *  workspace's centered column (`data-workspace-wide`) to carry its own gutters. Its sections
   *  flow into as many columns as the page holds, each one the panel's own layout. */
  return (
    <div
      data-workspace-wide={workspace ? '' : undefined}
      className={
        workspace
          ? '@container min-h-0 flex-1 overflow-y-auto px-4 pt-5 pb-4 md:px-6'
          : 'h-auto max-w-full px-3 pt-1 pb-3'
      }
    >
      {workspace ? (
        <div className="grid items-start gap-x-8 gap-y-4 @[54rem]:grid-cols-2 @[82rem]:grid-cols-3 @[110rem]:grid-cols-4">
          {sections.map((section) => (
            <Section
              key={section.id}
              section={section}
              setOption={setOption}
              conversation={conversation}
              webSearchNotice={webSearchNotice}
            />
          ))}
        </div>
      ) : (
        <Sections
          sections={sections}
          setOption={setOption}
          conversation={conversation}
          webSearchNotice={webSearchNotice}
        />
      )}
      {/* The two share a row while their labels fit, stack when a translation is too
          long for the panel, and a label longer than the panel itself wraps. On a page
          they keep their own width at the end of the row instead of stretching across it. */}
      <div className={cn('flex flex-wrap gap-2', workspace ? 'mt-6 sm:justify-end' : 'mt-5')}>
        <Button
          variant="outline"
          type="button"
          onClick={resetParameters}
          aria-label={localize('com_ui_reset_var', { 0: localize('com_ui_model_parameters') })}
          className={cn(
            'flex h-auto min-h-9 items-center justify-center whitespace-normal active:scale-[0.98] motion-reduce:transform-none',
            workspace ? 'flex-auto sm:flex-none' : 'flex-auto',
          )}
        >
          <RotateCcw
            key={resetCount}
            className={cn(
              'h-4 w-4 shrink-0 motion-reduce:animate-none',
              resetCount > 0 && 'animate-reset-spin',
            )}
            aria-hidden="true"
          />
          {localize('com_ui_reset')}
        </Button>
        <Button
          variant="default"
          onClick={openDialog}
          className={cn(
            'flex h-auto min-h-9 items-center justify-center font-semibold whitespace-normal',
            workspace ? 'flex-auto sm:flex-none' : 'flex-auto',
          )}
          type="button"
        >
          {localize('com_endpoint_save_as_preset')}
        </Button>
      </div>
      {preset && (
        <SaveAsPresetDialog open={isDialogOpen} onOpenChange={setIsDialogOpen} preset={preset} />
      )}
    </div>
  );
}
