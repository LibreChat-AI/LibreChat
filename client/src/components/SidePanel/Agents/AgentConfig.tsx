import { getEndpointField } from 'librechat-data-provider';
import { Input, Label, TextareaAutosize } from '@librechat/client';
import { Controller, useWatch, useFormContext } from 'react-hook-form';
import type { ReactNode } from 'react';
import type { InstructionsPromptStatus } from './Instructions';
import type { RemoteChoice } from './remote';
import type { AgentForm } from '~/common';
import { ResolvedProviderIcon } from '~/components/Endpoints/ResolvedProviderIcon';
import AgentCategorySelector from './AgentCategorySelector';
import { useLocalize, useAgentCapabilities } from '~/hooks';
import { isRemoteChoice, showsLocalTools } from './remote';
import { useAgentFileEntries } from './Tools/hooks';
import { useAgentPanelContext } from '~/Providers';
import { useProviderIcon } from '~/hooks/Endpoint';
import { OverflowTooltip } from '~/components/ui';
import ToolsSection from './Tools/ToolsSection';
import { getModelLabel, cn } from '~/utils';
import Instructions from './Instructions';
import RemoteSelect from './RemoteSelect';
import FileContext from './FileContext';
import AgentAvatar from './AgentAvatar';
import Starters from './Starters';
import { Panel } from '~/common';

const fieldClass = 'h-9';
const NO_REMOTE: RemoteChoice = { options: [] };

export default function AgentConfig({
  instructionsPromptStatus,
  onRetryInstructionsPrompt,
  channels,
  remote = NO_REMOTE,
  events,
}: {
  instructionsPromptStatus?: InstructionsPromptStatus;
  onRetryInstructionsPrompt?: () => void;
  /** The remote agents that can stand in for a model, and whether one does. */
  remote?: RemoteChoice;
  /** The Channels section, placed with the other parts that shape how people reach the agent. */
  channels?: ReactNode;
  /** The viewer's event subscriptions on the agent: what outside events start a run of it. */
  events?: ReactNode;
}) {
  const localize = useLocalize();
  const methods = useFormContext<AgentForm>();
  const { setActivePanel, endpointsConfig, agentsConfig } = useAgentPanelContext();
  const { contextEnabled } = useAgentCapabilities(agentsConfig?.capabilities);

  const {
    control,
    formState: { errors },
  } = methods;
  const provider = useWatch({ control, name: 'provider' });
  const model = useWatch({ control, name: 'model' });
  const agent = useWatch({ control, name: 'agent' });
  const agent_id = useWatch({ control, name: 'id' });
  const { contextFiles } = useAgentFileEntries();
  const isRemote = isRemoteChoice(remote);
  const showsTools = showsLocalTools(remote, {
    agent,
    sdk_runtime: methods.getValues('sdk_runtime'),
  });
  const showsRemote = remote.options.length > 0 || isRemote;

  const providerValue = typeof provider === 'string' ? provider : provider?.value;
  const modelLabels = getEndpointField(
    endpointsConfig,
    typeof providerValue === 'string' ? providerValue : undefined,
    'modelLabels',
  );
  const modelDisplayName = model ? (getModelLabel(modelLabels, model) ?? model) : undefined;
  const { provider: providerId, imageURL } = useProviderIcon({
    endpoint: providerValue as string,
    endpointsConfig,
  });

  const modelButton = (
    <OverflowTooltip
      description={modelDisplayName ?? ''}
      render={
        <button
          id="provider"
          type="button"
          onClick={() => setActivePanel(Panel.model)}
          aria-labelledby="agent-model-label provider-value"
          aria-describedby="agent-model-required"
          className={cn(
            'border-border-control bg-surface-secondary text-text-primary hover:bg-surface-tertiary focus-visible:ring-focus-control relative flex h-9 w-full min-w-0 items-center overflow-hidden rounded-lg border text-sm font-medium transition-colors focus:outline-hidden focus-visible:ring-2',
            model != null && model ? 'px-1' : 'px-3',
          )}
        >
          <div className="flex w-full min-w-0 items-center gap-2">
            {providerValue && (
              <div className="avatar-stroke bg-surface-primary text-text-primary relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full">
                <ResolvedProviderIcon
                  provider={providerId}
                  imageURL={imageURL}
                  size={16}
                  className="h-2/3 w-2/3"
                />
              </div>
            )}
            <span id="provider-value" data-overflow-target="" className="truncate">
              {modelDisplayName || localize('com_ui_select_model')}
            </span>
          </div>
        </button>
      }
    />
  );

  const nameField = (
    <Controller
      name="name"
      rules={{ required: localize('com_ui_agent_name_is_required') }}
      control={control}
      render={({ field }) => (
        <div className="flex flex-col">
          <Input
            {...field}
            value={field.value ?? ''}
            maxLength={256}
            className={cn(fieldClass, 'font-medium')}
            id="name"
            type="text"
            placeholder={localize('com_agents_name_placeholder')}
            aria-label={localize('com_ui_agent_name')}
            aria-required={true}
            aria-invalid={!!errors.name}
            aria-describedby={errors.name ? 'agent-name-error' : undefined}
          />
          {errors.name && (
            <div id="agent-name-error" className="text-text-destructive mt-1 text-xs" role="alert">
              {errors.name.message}
            </div>
          )}
        </div>
      )}
    />
  );
  const descriptionField = (
    <Controller
      name="description"
      control={control}
      render={({ field }) => (
        <TextareaAutosize
          {...field}
          value={field.value ?? ''}
          maxLength={512}
          minRows={1}
          maxRows={6}
          variant="field"
          className="resize-none"
          id="description"
          placeholder={localize('com_agents_description_placeholder')}
          aria-label={localize('com_ui_agent_description')}
        />
      )}
    />
  );

  const identity = (
    <>
      {/* IDENTITY: flat header, always visible, avatar inline */}
      <div className="mt-1 mb-3 flex items-center gap-3">
        <div className="shrink-0">
          <AgentAvatar avatar={agent?.['avatar'] ?? null} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {nameField}
          {descriptionField}
        </div>
      </div>
    </>
  );
  const modelField = (
    <div className="flex min-w-0 flex-col">
      <Label
        id="agent-model-label"
        variant="secondary"
        className="text-2xs mb-1 block font-medium tracking-wide uppercase"
        htmlFor="provider"
      >
        {localize('com_ui_model')}{' '}
        <span className="text-text-destructive" aria-hidden="true">
          *
        </span>
      </Label>
      {modelButton}
      {/* A button cannot carry `aria-required`, so its description says it instead. */}
      <span id="agent-model-required" hidden>
        {localize('com_ui_required')}
      </span>
    </div>
  );
  const categoryField = (
    <div className="flex flex-col">
      <Label
        id="agent-category-label"
        variant="secondary"
        className="text-2xs mb-1 block font-medium tracking-wide uppercase"
        htmlFor="category-selector"
      >
        {localize('com_ui_category')}{' '}
        <span className="text-text-destructive" aria-hidden="true">
          *
        </span>
      </Label>
      {/* The compact select insets itself; pulled out, it lines up with its label and Model. */}
      <div className={isRemote ? undefined : '-mx-1'}>
        <AgentCategorySelector
          className="w-full rounded-lg"
          /* On a row of its own it lines up with the field above. */
          variant={isRemote ? 'field' : undefined}
          labelledBy="agent-category-label"
          required={true}
        />
      </div>
    </div>
  );
  const modelFields = (
    <>
      {showsRemote && (
        <div className="mb-3 flex min-w-0 flex-col">
          <RemoteSelect
            choice={remote}
            captionClassName="text-2xs text-text-secondary mb-1 tracking-wide uppercase"
          />
        </div>
      )}
      {/* MODEL + CATEGORY: balanced 2-column grid */}
      <div className={cn('mb-3 grid gap-2', isRemote ? 'grid-cols-1' : 'grid-cols-2')}>
        {!isRemote && modelField}
        {categoryField}
      </div>
    </>
  );
  const instructions = (
    <>
      {/* INSTRUCTIONS */}
      <Instructions
        promptStatus={instructionsPromptStatus}
        onRetryLoad={onRetryInstructionsPrompt}
      />
    </>
  );
  const tools = (
    <>
      {/* TOOLS: unified built-ins / tools / actions / mcp / skills */}
      <ToolsSection agentId={agent_id} />

      {/* FILE CONTEXT: standalone section, separate from the tool library */}
      {contextEnabled && (
        <div className="mb-3">
          <FileContext agent_id={agent_id} files={contextFiles} />
        </div>
      )}
    </>
  );
  const starters = (
    <>
      {/* CONVERSATION STARTERS */}
      <Starters />
    </>
  );
  const details = (
    <>
      {/* CHANNELS: where else people can talk to the agent */}
      {channels}

      {/* EVENTS: what outside events start a run of the agent */}
      {events}
    </>
  );

  return (
    <div className="h-auto pt-1">
      {identity}
      {modelFields}
      {!isRemote && instructions}
      {showsTools && tools}
      {starters}
      {details}
    </div>
  );
}
