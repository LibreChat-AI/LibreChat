import React, { useMemo, useState } from 'react';
import { RotateCcw, X, ChevronDown } from 'lucide-react';
import { Controller, useFormContext } from 'react-hook-form';
import {
  Alert,
  Button,
  ErrorCard,
  TooltipAnchor,
  disclosureChevronVariants,
} from '@librechat/client';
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
import { retryAction } from '~/hooks/useLoadFailure';
import Collapse from '~/components/ui/Collapse';
import { useLiveAnnouncer } from '~/Providers';
import { ToggleSetting } from './Advanced/ui';
import ModelSelect from './ModelSelect';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';
import { cn } from '~/utils';

function Fold({ title, children }: { title: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(true);
  const id = React.useId();
  return (
    <section>
      <h3>
        <Button
          type="button"
          variant="disclosure"
          size="sm"
          className="-mx-3 w-[calc(100%+1.5rem)]"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
        >
          {title}
          <ChevronDown
            aria-hidden="true"
            className={disclosureChevronVariants({ expanded: open, className: 'ms-auto size-4' })}
          />
        </Button>
      </h3>
      <div id={id}>
        <Collapse open={open} overflowVisibleWhenOpen>
          <div className="flex flex-col gap-3 pt-2 pb-1">{children}</div>
        </Collapse>
      </div>
    </section>
  );
}

/**
 * The agent's model and its parameters.
 *
 * In the side panel this is the model page: one selector for the endpoint and the model,
 * the same one the chat header uses, with the parameters beneath it. On a full page the
 * selector sits in the form itself, so this view opens over it with the parameters alone,
 * grouped under independent disclosures.
 */
export default function ModelPanel({
  providers,
  modelsError,
  modelsReady,
  modelFailure,
  setActivePanel,
}: Pick<
  AgentModelPanelProps,
  'providers' | 'modelsError' | 'modelsReady' | 'modelFailure' | 'setActivePanel'
>) {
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
  const showModelError = workspace ? modelsError : modelFailure != null || modelsError;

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

  const resetLabel = localize('com_ui_reset_var', { 0: localize('com_ui_model_parameters') });
  const resetIcon = (
    <RotateCcw
      key={resetCount}
      className={cn('h-4 w-4 motion-reduce:animate-none', resetCount > 0 && 'animate-reset-spin')}
      strokeWidth={1.75}
      aria-hidden="true"
    />
  );
  const textOnly = (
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
  );
  const limits = sections.find((section) => section.id === 'limits');
  const groups = sections
    .filter((section) => section.id !== 'limits')
    .flatMap((section) => {
      if (section.id !== 'context') {
        return [section];
      }
      const caching = section.settings.filter(
        ({ key }) => key === 'promptCache' || key === 'promptCacheTtl',
      );
      return [
        { id: 'cache', label: 'com_ui_params_caching' as const, settings: caching },
        {
          ...section,
          label: 'com_ui_params_files_web' as const,
          settings: section.settings.filter((setting) => !caching.includes(setting)),
        },
      ].filter((group) => group.settings.length > 0);
    });
  const fields = (section: (typeof sections)[number]) => (
    <Packed
      single
      sections={[section]}
      setOption={setOption as t.TSetOption}
      conversation={modelParameters as Partial<t.TConversation>}
      webSearchNotice={webSearchNotice}
    />
  );
  return (
    <div
      className={cn(
        'flex w-full flex-col text-sm',
        workspace ? '@container/agent-params gap-4' : 'mb-1 gap-3',
      )}
      aria-busy={modelsPending}
    >
      {workspace ? (
        <header className="flex flex-wrap items-center gap-2">
          <h2 className="text-text-primary min-w-0 flex-auto text-base font-semibold wrap-anywhere">
            {localize('com_ui_model_parameters')}
          </h2>
          <div className="ms-auto flex items-center gap-2">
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
            <TooltipAnchor
              description={localize('com_ui_close')}
              render={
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
              }
            />
          </div>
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
      {!workspace && textOnly}
      {showModelError && (
        <ErrorCard
          message={localize('com_error_models_not_loaded')}
          manualRetryFailed={modelFailure?.manualRetryFailed}
          action={retryAction(modelFailure, localize('com_ui_retry'))}
        />
      )}
      {webSearchBlocked && (
        <Alert variant="warning" role="status">
          {localize('com_ui_native_web_search_denied')}
        </Alert>
      )}
      {/* Model Parameters */}
      {workspace && (
        <div className="flex flex-col gap-2">
          <Fold title={localize('com_ui_params_limits_input')}>
            {textOnly}
            {limits && fields(limits)}
          </Fold>
          {groups.map((section) => (
            <Fold key={section.id} title={localize(section.label)}>
              {fields(section)}
            </Fold>
          ))}
        </div>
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
