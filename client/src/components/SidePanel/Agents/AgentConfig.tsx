import { SlidersHorizontal } from 'lucide-react';
import { Button, Input, TooltipAnchor } from '@librechat/client';
import { Controller, useWatch, useFormContext } from 'react-hook-form';
import type { ReactNode } from 'react';
import type { InstructionsPromptStatus } from './Instructions';
import type { AgentForm, StringOption } from '~/common';
import { Disclosure, RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { useWorkspace } from '~/components/Workspace/presentation';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import AgentCategorySelector from './AgentCategorySelector';
import { useLocalize, useAgentCapabilities } from '~/hooks';
import AdvancedPanel from './Advanced/AdvancedPanel';
import { useAgentFileEntries } from './Tools/hooks';
import { useAgentPanelContext } from '~/Providers';
import VersionPanel from './Version/VersionPanel';
import ToolsSection from './Tools/ToolsSection';
import { validateEmail, cn } from '~/utils';
import Instructions from './Instructions';
import FileContext from './FileContext';
import AgentAvatar from './AgentAvatar';
import ModelSelect from './ModelSelect';
import { Field } from './Builder/Row';
import Group from './Builder/Group';
import Starters from './Starters';
import { Panel } from '~/common';

const fieldClass = 'h-9';
const NO_PROVIDERS: StringOption[] = [];

export default function AgentConfig({
  instructionsPromptStatus,
  onRetryInstructionsPrompt,
  channels,
  providers = NO_PROVIDERS,
  profileAction,
  capabilitiesAction,
  events,
}: {
  instructionsPromptStatus?: InstructionsPromptStatus;
  onRetryInstructionsPrompt?: () => void;
  /** The endpoints an agent may run on, which is all the page's model selector lists. */
  providers?: StringOption[];
  /** The Channels section, placed with the other parts that shape how people reach the agent. */
  channels?: ReactNode;
  /** Sits at the end of the Profile heading, the top right of the form beside the history
   *  pane, such as the control that puts that pane away. */
  profileAction?: ReactNode;
  /** Sits at the end of the Capabilities heading, where the two-column form puts that
   *  column beside the history pane. */
  capabilitiesAction?: ReactNode;
  /** The viewer's event subscriptions on the agent: what outside events start a run of it. */
  events?: ReactNode;
}) {
  const localize = useLocalize();
  const workspace = useWorkspace();
  const methods = useFormContext<AgentForm>();
  const { setActivePanel, agentsConfig } = useAgentPanelContext();
  const { contextEnabled } = useAgentCapabilities(agentsConfig?.capabilities);

  const {
    control,
    formState: { errors, isSubmitted },
  } = methods;
  const model = useWatch({ control, name: 'model' });
  const agent = useWatch({ control, name: 'agent' });
  const agent_id = useWatch({ control, name: 'id' });
  const { contextFiles } = useAgentFileEntries();

  const nameField = (
    <Controller
      name="name"
      rules={{ required: localize('com_ui_agent_name_is_required') }}
      control={control}
      render={({ field }) => (
        <div className={workspace ? 'flex min-w-0 flex-col gap-1' : 'flex flex-col'}>
          {workspace && (
            <FieldLabel
              htmlFor="name"
              label={localize('com_ui_name')}
              required={true}
              error={errors.name?.message}
              errorId="agent-name-error"
            />
          )}
          <Input
            {...field}
            value={field.value ?? ''}
            maxLength={256}
            className={cn(!workspace && fieldClass, 'font-medium')}
            id="name"
            type="text"
            placeholder={localize('com_agents_name_placeholder')}
            aria-label={localize('com_ui_agent_name')}
            aria-required={workspace ? true : undefined}
            aria-invalid={!!errors.name}
            aria-describedby={errors.name ? 'agent-name-error' : undefined}
          />
          {!workspace && errors.name && (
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
        <Input
          {...field}
          value={field.value ?? ''}
          maxLength={512}
          className={workspace ? undefined : fieldClass}
          id="description"
          type="text"
          placeholder={localize('com_agents_description_placeholder')}
          aria-label={localize('com_ui_agent_description')}
        />
      )}
    />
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
      {contextEnabled && <FileContext agent_id={agent_id} files={contextFiles} />}
    </>
  );
  const starters = (
    <>
      {/* CONVERSATION STARTERS */}
      <Starters />
    </>
  );
  const supportContact = (
    <div className={workspace ? 'grid gap-2 sm:grid-cols-2' : 'space-y-2'}>
      <Controller
        name="support_contact.name"
        control={control}
        rules={{
          minLength: {
            value: 3,
            message: localize('com_ui_support_contact_name_min_length', { minLength: 3 }),
          },
        }}
        render={({ field, fieldState: { error } }) => (
          <div className="flex flex-col">
            <Input
              {...field}
              value={field.value ?? ''}
              className={cn(
                !workspace && fieldClass,
                !workspace && error && 'border-border-destructive border-2',
              )}
              id="support-contact-name"
              type="text"
              placeholder={localize('com_ui_support_contact_name_placeholder')}
              aria-label={localize('com_ui_support_contact_name')}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'support-contact-name-error' : undefined}
            />
            {!workspace && error && (
              <span
                id="support-contact-name-error"
                className="text-text-destructive mt-1 text-xs"
                role="alert"
                aria-live="polite"
              >
                {error.message}
              </span>
            )}
          </div>
        )}
      />
      <Controller
        name="support_contact.email"
        control={control}
        rules={{
          validate: (value) =>
            validateEmail(value ?? '', localize('com_ui_support_contact_email_invalid')),
        }}
        render={({ field, fieldState: { error } }) => (
          <div className="flex flex-col">
            <Input
              {...field}
              value={field.value ?? ''}
              className={cn(
                !workspace && fieldClass,
                !workspace && error && 'border-border-destructive border-2',
              )}
              id="support-contact-email"
              type="email"
              placeholder={localize('com_ui_support_contact_email_placeholder')}
              aria-label={localize('com_ui_support_contact_email')}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'support-contact-email-error' : undefined}
            />
            {!workspace && error && (
              <span
                id="support-contact-email-error"
                className="text-text-destructive mt-1 text-xs"
                role="alert"
                aria-live="polite"
              >
                {error.message}
              </span>
            )}
          </div>
        )}
      />
    </div>
  );

  const modelMissing = isSubmitted && !model;
  if (workspace) {
    /* Two columns of one build pane. The first holds what the author writes: who the agent
       is, which model runs it, how a chat opens and what it is told. The second holds what the author
       attaches, as one list. Every group opens with the same heading, so the columns and
       the preview beside them share a first line. */
    return (
      <div data-page-columns="">
        <div data-page-main="">
          <Section title={localize('com_agents_section_profile')} action={profileAction}>
            {/* The avatar spans both rows, so the description sits under the name instead of
              starting a third row of its own. */}
            <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)_12.5rem]">
              <div className="row-span-2 shrink-0 self-center sm:row-span-2">
                <AgentAvatar avatar={agent?.['avatar'] ?? null} />
              </div>
              {nameField}
              <div className="col-start-2 flex flex-col gap-1 sm:col-start-3 sm:row-start-1">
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
              <div className="col-span-full sm:col-span-2 sm:col-start-2">{descriptionField}</div>
            </div>
          </Section>

          <Section title={localize('com_agents_section_behavior')} data-page-fill="">
            <div className="mb-4 flex flex-col gap-1">
              <FieldLabel
                id="agent-model-label"
                htmlFor="provider"
                label={localize('com_ui_model')}
                required={true}
                error={modelMissing ? localize('com_agents_editor_model_required') : undefined}
                errorId="agent-model-error"
              />
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  {/* On the page the menus open over a surface their own edge matches, so
                    they take a stronger one here. */}
                  <ModelSelect
                    providers={providers}
                    invalid={modelMissing}
                    describedBy={modelMissing ? 'agent-model-error' : undefined}
                    labelledBy="agent-model-label"
                    popoverClassName="border-border-medium"
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  /* Parameters belong to a model, so there is nothing to tune until one is picked. */
                  disabled={!model}
                  onClick={() => setActivePanel(Panel.model)}
                >
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                  {localize('com_ui_parameters')}
                </Button>
              </div>
            </div>
            {/* What the agent offers to be asked comes before what it is told, and takes
              only the rows it has; the instructions keep the rest of the column. */}
            {starters}
            <div data-page-field="">{instructions}</div>
          </Section>
        </div>

        <div data-page-side="">
          <Section title={localize('com_agents_section_capabilities')} action={capabilitiesAction}>
            <Rows>{tools}</Rows>
          </Section>

          <Section title={localize('com_agents_editor_access')}>
            <Rows>
              {channels}
              {events}
              <div role="group" aria-labelledby="support-contact-heading" className="pb-2">
                <RowHead id="support-contact-heading" label={localize('com_ui_support_contact')}>
                  {/* Both fields' messages share the heading line, so the inputs never move. */}
                  {(errors.support_contact?.name ?? errors.support_contact?.email) != null && (
                    <span
                      role="alert"
                      className="text-status-error truncate text-xs"
                      title={
                        errors.support_contact?.name?.message ??
                        errors.support_contact?.email?.message
                      }
                    >
                      <span id="support-contact-name-error">
                        {errors.support_contact?.name?.message}
                      </span>
                      {errors.support_contact?.name != null && errors.support_contact?.email != null
                        ? ' · '
                        : null}
                      <span id="support-contact-email-error">
                        {errors.support_contact?.email?.message}
                      </span>
                    </span>
                  )}
                </RowHead>
                {supportContact}
              </div>
            </Rows>
          </Section>

          <Section title={localize('com_ui_advanced')}>
            <AdvancedPanel />
          </Section>

          {agent_id && (
            /* Beside a wide form the page shows the history in its own pane instead. */
            <div data-agent-version-inline="">
              <Disclosure
                title={localize('com_ui_agent_version_history')}
                summary={
                  typeof agent?.version === 'number' && agent.version > 0
                    ? localize('com_agents_editor_version', { 0: agent.version })
                    : undefined
                }
              >
                <VersionPanel />
              </Disclosure>
            </div>
          )}
        </div>
      </div>
    );
  }

  /* The panel reads top to bottom as the agent is made: who it is, what runs it, what it is
     told and offered, what it can do and carry, and how people reach it. Each group is a
     heading and its rows; spacing alone sets the groups apart. */
  return (
    <div className="@container flex h-auto flex-col gap-6 pt-5 pb-2">
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <div className="shrink-0">
            <AgentAvatar avatar={agent?.['avatar'] ?? null} />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {nameField}
            {descriptionField}
          </div>
        </div>
        <Field
          id="agent-category-label"
          htmlFor="category-selector"
          label={
            <>
              {localize('com_ui_category')}{' '}
              <span className="text-text-destructive" aria-hidden="true">
                *
              </span>
            </>
          }
        >
          <AgentCategorySelector
            className="w-full rounded-lg"
            labelledBy="agent-category-label"
            required={true}
          />
        </Field>
      </div>

      <Group title={localize('com_agents_section_model')}>
        <Field
          id="agent-model-label"
          htmlFor="provider"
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
            <ModelSelect
              providers={providers}
              invalid={modelMissing}
              describedBy={modelMissing ? 'agent-model-error' : undefined}
              labelledBy="agent-model-label"
            />
          </div>
          <TooltipAnchor
            description={localize('com_ui_model_parameters')}
            render={
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="shrink-0"
                aria-label={localize('com_ui_model_parameters')}
                /* Parameters belong to a model, so there is nothing to tune until one is picked. */
                disabled={!model}
                onClick={() => setActivePanel(Panel.model)}
              >
                <SlidersHorizontal className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        </Field>
        {modelMissing && (
          <span id="agent-model-error" role="alert" className="text-text-destructive text-xs">
            {localize('com_agents_editor_model_required')}
          </span>
        )}
      </Group>

      {instructions}
      {starters}
      <ToolsSection agentId={agent_id} />

      <Group title={localize('com_agents_editor_access')}>
        {channels}
        {events}
        <fieldset className="min-w-0 border-0 p-0">
          <legend className="text-text-primary mb-2 text-sm font-medium">
            {localize('com_ui_support_contact')}
          </legend>
          {supportContact}
        </fieldset>
      </Group>
    </div>
  );
}
