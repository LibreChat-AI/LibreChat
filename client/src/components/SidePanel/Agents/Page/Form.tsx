import { SlidersHorizontal } from 'lucide-react';
import { Controller, useWatch, useFormContext } from 'react-hook-form';
import {
  Button,
  Input,
  TextareaAutosize,
  TooltipAnchor,
  Popover,
  PopoverContent,
  PopoverTrigger,
  holdPopupEscape,
  PopoverPortal,
  useMediaQuery,
  useRemScale,
} from '@librechat/client';
import type { ReactNode } from 'react';
import type { InstructionsPromptStatus } from '~/components/SidePanel/Agents/Instructions';
import type { RemoteChoice } from '~/components/SidePanel/Agents/remote';
import type { AgentForm, StringOption } from '~/common';
import AgentCategorySelector from '~/components/SidePanel/Agents/AgentCategorySelector';
import { isRemoteChoice, showsLocalTools } from '~/components/SidePanel/Agents/remote';
import SupportContact from '~/components/SidePanel/Agents/Advanced/SupportContact';
import MaxAgentSteps from '~/components/SidePanel/Agents/Advanced/MaxAgentSteps';
import { useAgentFileEntries } from '~/components/SidePanel/Agents/Tools/hooks';
import ToolsSection from '~/components/SidePanel/Agents/Tools/ToolsSection';
import AgentChain from '~/components/SidePanel/Agents/Advanced/AgentChain';
import Instructions from '~/components/SidePanel/Agents/Instructions';
import RemoteSelect from '~/components/SidePanel/Agents/RemoteSelect';
import Callers from '~/components/SidePanel/Agents/Advanced/Callers';
import FileContext from '~/components/SidePanel/Agents/FileContext';
import AgentAvatar from '~/components/SidePanel/Agents/AgentAvatar';
import ModelSelect from '~/components/SidePanel/Agents/ModelSelect';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import Starters from '~/components/SidePanel/Agents/Starters';
import { useLocalize, useAgentCapabilities } from '~/hooks';
import { useAgentPanelContext } from '~/Providers';
import VersionPanel from '../Version/VersionPanel';
import useColumns, { useLabels } from './columns';
import Identifiers from './Identifiers';
import { Panel } from '~/common';
import Card from './Card';

/** Who the agent is. */
function Identity() {
  const localize = useLocalize();
  const { control, formState } = useFormContext<AgentForm>();
  const agent = useWatch({ control, name: 'agent' });
  const { errors } = formState;
  return (
    <Card title={localize('com_agents_section_profile')}>
      <div data-agent-avatar="" className="flex items-center gap-2">
        <div className="shrink-0">
          <AgentAvatar avatar={agent?.['avatar'] ?? null} />
        </div>
        <Controller
          name="name"
          rules={{ required: localize('com_ui_agent_name_is_required') }}
          control={control}
          render={({ field }) => (
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <FieldLabel
                htmlFor="name"
                label={localize('com_ui_name')}
                required={true}
                error={errors.name?.message}
                errorId="agent-name-error"
              />
              <Input
                {...field}
                value={field.value ?? ''}
                maxLength={256}
                id="name"
                type="text"
                placeholder={localize('com_agents_name_placeholder')}
                aria-label={localize('com_ui_agent_name')}
                aria-required={true}
                aria-invalid={!!errors.name}
                aria-describedby={errors.name ? 'agent-name-error' : undefined}
              />
            </div>
          )}
        />
      </div>
      <div data-agent-field="" className="flex flex-col gap-2">
        <FieldLabel
          id="agent-category-label"
          htmlFor="category-selector"
          label={localize('com_ui_category')}
          required={true}
        />
        <AgentCategorySelector
          className="w-full"
          variant="field"
          labelledBy="agent-category-label"
          required={true}
        />
      </div>
      <div data-agent-field="" className="flex flex-col gap-2">
        <FieldLabel htmlFor="description" label={localize('com_ui_description')} />
        <Controller
          name="description"
          control={control}
          render={({ field }) => (
            <TextareaAutosize
              {...field}
              value={field.value ?? ''}
              maxLength={512}
              minRows={2}
              maxRows={6}
              variant="field"
              className="resize-none"
              id="description"
              placeholder={localize('com_agents_description_placeholder')}
              aria-label={localize('com_ui_agent_description')}
            />
          )}
        />
      </div>
    </Card>
  );
}

/** What runs the agent, and what the people who use it may change about that. */
function Behavior({
  providers,
  modelPanel,
  modelError,
  remote,
  local,
}: {
  providers: StringOption[];
  modelPanel: ReactNode;
  modelError?: ReactNode;
  remote: RemoteChoice;
  /** The agent runs here, so step limits and a chain mean something to it. */
  local: boolean;
}) {
  const localize = useLocalize();
  const { activePanel, setActivePanel } = useAgentPanelContext();
  const scale = useRemScale();
  const wide = useMediaQuery('(min-width: 52rem)');
  const { control, formState } = useFormContext<AgentForm>();
  const id = useWatch({ control, name: 'id' });
  const model = useWatch({ control, name: 'model' });
  const chain = useWatch({ control, name: 'agent_ids' });
  const isRemote = isRemoteChoice(remote);
  const missing = formState.isSubmitted && !model;
  const parameters = localize('com_ui_parameters');

  return (
    <Card title={localize('com_agents_section_behavior')}>
      {(remote.options.length > 0 || isRemote) && (
        <div data-agent-field={isRemote ? 'remote' : ''} className="flex flex-col gap-2">
          <RemoteSelect choice={remote} captionClassName="text-sm" />
        </div>
      )}
      {!isRemote && (
        <div data-agent-field="" className="flex flex-col gap-2">
          <FieldLabel
            id="agent-model-label"
            htmlFor="provider"
            label={localize('com_ui_model')}
            required={true}
            error={missing ? localize('com_agents_editor_model_required') : undefined}
            errorId="agent-model-error"
          />
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <ModelSelect
                select
                providers={providers}
                invalid={missing}
                describedBy={missing ? 'agent-model-error' : undefined}
                labelledBy="agent-model-label"
              />
            </div>
            <Popover
              open={!!model && activePanel === Panel.model}
              onOpenChange={(open) => setActivePanel(open ? Panel.model : Panel.builder)}
            >
              <PopoverTrigger asChild>
                <TooltipAnchor
                  description={parameters}
                  render={
                    <Button
                      type="button"
                      variant="outline-toggle"
                      size="icon"
                      className="shrink-0"
                      aria-label={parameters}
                      disabled={!model}
                    >
                      <SlidersHorizontal className="size-4" aria-hidden="true" />
                    </Button>
                  }
                />
              </PopoverTrigger>
              <PopoverPortal>
                <PopoverContent
                  data-agent-parameters=""
                  onEscapeKeyDown={holdPopupEscape}
                  aria-label={localize('com_ui_model_parameters')}
                  side={wide ? 'right' : 'bottom'}
                  sideOffset={8}
                  collisionPadding={wide ? 12 : 16 * scale}
                  className="z-30 w-[min(27rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain"
                  style={{ maxHeight: 'var(--radix-popover-content-available-height)' }}
                >
                  <div className="p-4">{modelPanel}</div>
                </PopoverContent>
              </PopoverPortal>
            </Popover>
          </div>
        </div>
      )}
      {!isRemote && modelError}
      {local && (
        <>
          <MaxAgentSteps />
          {(chain?.length ?? 0) > 0 && (
            <Controller
              name="agent_ids"
              control={control}
              defaultValue={[]}
              render={({ field }) => <AgentChain field={field} currentAgentId={id} />}
            />
          )}
          <Callers />
        </>
      )}
    </Card>
  );
}

/** The agent page's form. Left stands who the agent is, what runs it and what surrounds it;
 *  right what it is told, how a chat opens, what it can use and where else it answers. */
export default function Form({
  instructionsPromptStatus,
  onRetryInstructionsPrompt,
  channels,
  automations,
  editingAutomation,
  providers,
  modelPanel,
  modelError,
  remote,
  history,
  isSaving,
  onRestoring,
  onRestored,
}: {
  instructionsPromptStatus?: InstructionsPromptStatus;
  onRetryInstructionsPrompt?: () => void;
  /** Where else people can talk to the agent. */
  channels?: ReactNode;
  /** What starts a run of the agent without anybody asking. */
  automations?: ReactNode;
  editingAutomation?: boolean;
  /** The endpoints an agent may run on, which is all the model selector lists. */
  providers: StringOption[];
  modelPanel: ReactNode;
  modelError?: ReactNode;
  /** The remote agents that can stand in for a model, and whether one does. */
  remote: RemoteChoice;
  /** Absent for an agent without one, such as a new agent. */
  history?: boolean;
  isSaving?: boolean;
  onRestoring?: (value: boolean) => void;
  onRestored?: () => void;
}) {
  const localize = useLocalize();
  const { node, ref, split } = useColumns();
  const { agentsConfig } = useAgentPanelContext();
  const { contextEnabled } = useAgentCapabilities(agentsConfig?.capabilities);
  const { control, getValues } = useFormContext<AgentForm>();
  const agent = useWatch({ control, name: 'agent' });
  const id = useWatch({ control, name: 'id' });
  const { contextFiles } = useAgentFileEntries();
  const local = showsLocalTools(remote, { agent, sdk_runtime: getValues('sdk_runtime') });

  const isRemote = isRemoteChoice(remote);
  useLabels(node, id, isRemote, history);
  /* A remote agent has no instructions here to fill the wide column, so what starts it does. */
  const starts = automations != null && isRemote;

  const columns = {
    lead: (
      <>
        <Identity />
        <Behavior
          modelError={modelError}
          modelPanel={modelPanel}
          providers={providers}
          remote={remote}
          local={local}
        />
      </>
    ),
    main: (
      <>
        {!isRemote && (
          <Card grow>
            <Instructions
              promptStatus={instructionsPromptStatus}
              onRetryLoad={onRetryInstructionsPrompt}
            />
          </Card>
        )}
        <Card>
          <Starters />
        </Card>
        {local && (
          <Card title={localize('com_agents_section_capabilities')}>
            <ToolsSection agentId={id} />
            {contextEnabled && <FileContext agent_id={id} files={contextFiles} />}
          </Card>
        )}
        {channels != null && <Card>{channels}</Card>}
        {starts && <Card grow>{automations}</Card>}
      </>
    ),
    rest: (
      <Card title={localize('com_ui_advanced')} grow>
        {!starts && automations}
        <div data-agent-details="" className="flex min-w-0 flex-col gap-2">
          <SupportContact />
          {history && (
            <VersionPanel
              key={id}
              isSaving={isSaving}
              onRestoring={onRestoring}
              onRestored={onRestored}
            />
          )}
          <Identifiers />
        </div>
      </Card>
    ),
  };
  const order = split ? (['lead', 'rest', 'main'] as const) : (['lead', 'main', 'rest'] as const);

  return (
    <div ref={ref} data-agent-columns="">
      {order.map((name) => (
        <div
          key={name}
          data-agent-column={name}
          inert={editingAutomation && name === 'main' ? '' : undefined}
        >
          {columns[name]}
        </div>
      ))}
    </div>
  );
}
