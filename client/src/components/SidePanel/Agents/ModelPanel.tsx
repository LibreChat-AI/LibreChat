import React, { useMemo, useState } from 'react';
import { RotateCcw, SlidersHorizontal } from 'lucide-react';
import { Controller, useFormContext } from 'react-hook-form';
import { Alert, Button, OGDialogTitle } from '@librechat/client';
import type * as t from 'librechat-data-provider';
import type { AgentForm, AgentModelPanelProps } from '~/common';
import { groupParameters, hasControl } from '~/components/SidePanel/Parameters/groups';
import { componentMapping } from '~/components/SidePanel/Parameters/components';
import Sections from '~/components/SidePanel/Parameters/Sections';
import useModelParameters from './useModelParameters';
import { useLiveAnnouncer } from '~/Providers';
import { ToggleSetting } from './Advanced/ui';
import { Field, Tile } from './Builder/Row';
import ModelSelect from './ModelSelect';
import { useLocalize } from '~/hooks';
import Group from './Builder/Group';
import { Panel } from '~/common';
import { cn } from '~/utils';

/**
 * The agent's model and its parameters, in the dialog the Model row opens: the selector the
 * chat header uses, the parameters packed into rows with Reset at their heading, and whether
 * the model reads text only.
 */
export default function ModelPanel({
  providers,
  modelsError,
  modelsReady,
  setActivePanel,
}: Pick<AgentModelPanelProps, 'providers' | 'modelsError' | 'modelsReady' | 'setActivePanel'>) {
  const localize = useLocalize();
  const { announcePolite } = useLiveAnnouncer();

  const { control, setValue } = useFormContext<AgentForm>();
  const { provider, modelParameters, endpointsConfig, parameterSettings, webSearchAllowed } =
    useModelParameters();
  const modelsPending = !modelsReady && !modelsError;

  const bedrockRegions = useMemo(() => {
    return endpointsConfig?.[provider]?.availableRegions ?? [];
  }, [endpointsConfig, provider]);

  /** The rendered set omits role-gated controls; `parameterSettings.parameters`
   *  stays complete so the pruning in `useModelParameters` still recognises them. */
  const { visibleParameters: parameters } = parameterSettings;
  const webSearchBlocked =
    !webSearchAllowed &&
    (modelParameters?.web_search === true ||
      parameterSettings.parameters.some((parameter) => parameter.key === 'web_search'));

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

  const resetLabel = localize('com_ui_reset_var', { 0: localize('com_ui_model_parameters') });
  return (
    <div className="@container flex w-full flex-col gap-5 text-sm" aria-busy={modelsPending}>
      <header className="flex items-center gap-3 pe-8">
        <Tile>
          <SlidersHorizontal className="size-4" strokeWidth={1.75} />
        </Tile>
        <OGDialogTitle className="truncate text-lg font-semibold">
          {localize('com_ui_model')}
        </OGDialogTitle>
      </header>
      <Field
        id="model-label"
        htmlFor="model-provider"
        label={
          <>
            {localize('com_ui_model')}{' '}
            <span className="text-text-destructive" aria-hidden="true">
              *
            </span>
          </>
        }
      >
        <div className="min-w-0 flex-1">
          <ModelSelect id="model-provider" providers={providers} labelledBy="model-label" />
        </div>
      </Field>
      {modelsError && <Alert variant="error">{localize('com_error_models_not_loaded')}</Alert>}
      {webSearchBlocked && (
        <Alert variant="warning" role="status">
          {localize('com_ui_native_web_search_denied')}
        </Alert>
      )}
      {sections.length > 0 && (
        <Group
          title={localize('com_ui_parameters')}
          action={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={resetLabel}
              onClick={handleResetParameters}
            >
              <RotateCcw
                key={resetCount}
                className={cn(
                  'size-4 motion-reduce:animate-none',
                  resetCount > 0 && 'animate-reset-spin',
                )}
                strokeWidth={1.75}
                aria-hidden="true"
              />
              {localize('com_ui_reset')}
            </Button>
          }
        >
          <Sections
            sections={sections}
            setOption={setOption as t.TSetOption}
            conversation={modelParameters as Partial<t.TConversation>}
          />
        </Group>
      )}
      <Group title={localize('com_agents_section_input')}>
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
      </Group>
      <div className="flex justify-end">
        <Button type="button" onClick={() => setActivePanel(Panel.builder)}>
          {localize('com_ui_done')}
        </Button>
      </div>
    </div>
  );
}
