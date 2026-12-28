import React, { useMemo, useState } from 'react';
import { RotateCcw, X } from 'lucide-react';
import { Alert, Button } from '@librechat/client';
import { getEndpointField } from 'librechat-data-provider';
import { Controller, useFormContext } from 'react-hook-form';
import type * as t from 'librechat-data-provider';
import type { AgentForm, AgentModelPanelProps } from '~/common';
import { webSearchSwitchesCustomEndpoint } from '~/components/SidePanel/Parameters/routing';
import { groupParameters, hasControl } from '~/components/SidePanel/Parameters/groups';
import { componentMapping } from '~/components/SidePanel/Parameters/components';
import { useWorkspace } from '~/components/Workspace/presentation';
import Sections from '~/components/SidePanel/Parameters/Sections';
import Packed from '~/components/SidePanel/Parameters/Packed';
import BackButton from '~/components/SidePanel/BackButton';
import useModelParameters from './useModelParameters';
import { useLiveAnnouncer } from '~/Providers';
import { ToggleSetting } from './Advanced/ui';
import { cn, getModelLabel } from '~/utils';
import ModelSelect from './ModelSelect';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';

/**
 * The agent's model and its parameters.
 *
 * In the side panel this is the model page: one selector for the endpoint and the model,
 * the same one the chat header uses, with the parameters beneath it. On a full page the
 * selector sits in the form itself, so this view opens over it with the parameters alone,
 * packed into rows, and names the model as context beside its title.
 */
export default function ModelPanel({
  providers,
  modelsError,
  modelsReady,
  setActivePanel,
}: Pick<AgentModelPanelProps, 'providers' | 'modelsError' | 'modelsReady' | 'setActivePanel'>) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const { announcePolite } = useLiveAnnouncer();

  const { control, setValue } = useFormContext<AgentForm>();
  const {
    model,
    provider,
    modelParameters,
    endpointsConfig,
    startupConfig,
    parameterSettings,
    webSearchAllowed,
  } = useModelParameters();
  const modelsPending = !modelsReady && !modelsError;

  /** Display-only labels for the workspace header; the form still stores the model id. */
  const modelLabels = useMemo(
    () => getEndpointField(endpointsConfig, provider, 'modelLabels'),
    [endpointsConfig, provider],
  );

  const bedrockRegions = useMemo(() => {
    return endpointsConfig?.[provider]?.availableRegions ?? [];
  }, [endpointsConfig, provider]);

  /** The rendered set omits role-gated controls; `parameterSettings.parameters`
   *  stays complete so the pruning in `useModelParameters` still recognises them. */
  const { visibleParameters: parameters } = parameterSettings;
  const webSearchBlocked = !webSearchAllowed && parameterSettings.nativeWebSearchRequested;
  const webSearchUsesResponsesApi = webSearchSwitchesCustomEndpoint({
    provider,
    model,
    endpointsConfig,
    startupConfig,
    values: modelParameters,
    webSearchVisible:
      webSearchAllowed && (parameters ?? []).some((parameter) => parameter.key === 'web_search'),
  });
  const webSearchNotice = webSearchUsesResponsesApi ? (
    <Alert variant="info" role="status">
      {localize('com_ui_web_search_uses_responses_api')}
    </Alert>
  ) : undefined;

  /** Same grouping as the chat panel: region choices are filled in first, and a
   *  control with nothing to render is dropped so no section stands empty. */
  const sections = useMemo(
    () =>
      groupParameters(
        (parameters ?? [])
          .map((setting) =>
            setting.key === 'region' && bedrockRegions.length > 0
              ? { ...setting, options: bedrockRegions }
              : setting,
          )
          .filter((setting) => componentMapping[setting.component] != null && hasControl(setting)),
      ),
    [parameters, bedrockRegions],
  );

  const setOption = (optionKey: keyof t.AgentModelParameters) => (value: t.AgentParameterValue) => {
    /* Marked dirty so leaving or starting a chat counts a parameter change as an edit. */
    setValue(`model_parameters.${optionKey}`, value, { shouldDirty: true });
  };

  /** Remounting the icon with a new key replays its one-turn spin on every press. */
  const [resetCount, setResetCount] = useState(0);
  const handleResetParameters = () => {
    setValue('model_parameters', {} as t.AgentModelParameters, { shouldDirty: true });
    announcePolite({ message: localize('com_ui_model_parameters_reset'), isStatus: true });
    setResetCount((count) => count + 1);
  };

  const current = model
    ? (getModelLabel(modelLabels, model) ?? model)
    : localize('com_ui_select_model');
  const resetLabel = localize('com_ui_reset_var', { 0: localize('com_ui_model_parameters') });
  const resetIcon = (
    <RotateCcw
      key={resetCount}
      className={cn('h-4 w-4 motion-reduce:animate-none', resetCount > 0 && 'animate-reset-spin')}
      strokeWidth={1.75}
      aria-hidden="true"
    />
  );
  return (
    <div
      className={cn('flex w-full flex-col text-sm', workspace ? 'gap-4' : 'mb-1 gap-3')}
      aria-busy={modelsPending}
    >
      {workspace ? (
        /* One line over the form it opens on: what this is, which model it is for, and
          the two ways to be done with it. */
        <header className="flex items-center gap-2">
          <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-baseline sm:gap-2">
            <h2 className="text-text-primary shrink-0 text-base font-semibold">
              {localize('com_ui_model_parameters')}
            </h2>
            <p className="text-text-secondary truncate text-sm" data-testid="parameters-model">
              {current}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            aria-label={resetLabel}
            onClick={handleResetParameters}
          >
            {resetIcon}
            {localize('com_ui_reset')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-theme"
            className="shrink-0"
            aria-label={localize('com_ui_close')}
            onClick={() => setActivePanel(Panel.builder)}
          >
            <X className="size-4" aria-hidden="true" />
          </Button>
        </header>
      ) : (
        <header className="grid grid-cols-[auto_1fr_auto] items-center gap-2 pt-1">
          <BackButton onClick={() => setActivePanel(Panel.builder)} />
          <h2 className="text-text-primary text-center text-base font-semibold">
            {localize('com_ui_model_parameters')}
          </h2>
          <span
            aria-hidden="true"
            className="size-theme-button min-h-theme-target min-w-theme-target"
          />
        </header>
      )}
      {!workspace && (
        <div>
          <label
            id="model-label"
            className="text-text-secondary text-2xs mb-1 block font-medium tracking-wide uppercase"
            htmlFor="provider"
          >
            {localize('com_ui_model')}{' '}
            <span className="text-text-destructive" aria-hidden="true">
              *
            </span>
          </label>
          <ModelSelect providers={providers} labelledBy="model-label" />
        </div>
      )}
      <Controller
        name="text_only"
        control={control}
        render={({ field }) => (
          <ToggleSetting
            id="agent-text-only"
            label={localize('com_ui_agent_text_only')}
            checked={field.value === true}
            onCheckedChange={field.onChange}
            info={<p>{localize('com_ui_agent_text_only_info')}</p>}
          />
        )}
      />
      {modelsError && <Alert variant="error">{localize('com_error_models_not_loaded')}</Alert>}
      {webSearchBlocked && (
        <Alert variant="warning" role="status">
          {localize('com_ui_native_web_search_denied')}
        </Alert>
      )}
      {/* Model Parameters */}
      {sections.length > 0 && workspace && (
        <Packed
          sections={sections}
          setOption={setOption as t.TSetOption}
          conversation={modelParameters as Partial<t.TConversation>}
          webSearchNotice={webSearchNotice}
        />
      )}
      {sections.length > 0 && !workspace && (
        <div className="h-auto max-w-full">
          <Sections
            sections={sections}
            setOption={setOption as t.TSetOption}
            conversation={modelParameters as Partial<t.TConversation>}
            webSearchNotice={webSearchNotice}
          />
        </div>
      )}
      {/* On a page Reset sits in the title line; a panel keeps it under the parameters. */}
      {!workspace && (
        <Button
          variant="outline"
          onClick={handleResetParameters}
          className="text-text-secondary hover:bg-surface-secondary mt-2 h-9 w-full rounded-xl font-medium"
        >
          {resetIcon}
          {resetLabel}
        </Button>
      )}
    </div>
  );
}
