import { useRef, useState } from 'react';
import { Folder } from 'lucide-react';
import { Controller } from 'react-hook-form';
import { Button, ControlCombobox, Input } from '@librechat/client';
import type { ScheduleForm } from './form';
import { FieldLabel } from '~/components/Workspace/Page/Field';
import { Section } from '~/components/Workspace/Page/Section';
import { VariableEditor } from '~/components/Variables';
import Placeholders from './Placeholders';
import Destination from './Destination';
import { useLocalize } from '~/hooks';

/** What the schedule is, who runs it, where its chats land and what it asks. Each message
 *  shares its label's line, so a field never moves when one appears or clears.
 *
 *  A dialog cannot hold a popover that portals to the body (its focus trap would reject
 *  the clicks), so `dialog` keeps the pickers inside it. */
export default function Fields({ f, dialog = false }: { f: ScheduleForm; dialog?: boolean }) {
  const localize = useLocalize();
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const projectRequired = useRef(false);
  const {
    control,
    form: {
      register,
      formState: { errors },
    },
    schedule,
    agents,
    projects,
    fillsFields,
    enabled,
  } = f;
  const portal = !dialog;
  projectRequired.current = projects.required && (schedule == null || enabled);
  return (
    <Section
      title={localize('com_ui_schedule')}
      data-page-fill={dialog ? undefined : ''}
      info={localize('com_ui_schedule_info')}
    >
      <div className="mb-4 flex flex-col gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <FieldLabel
            htmlFor="schedule-name"
            label={localize('com_ui_name')}
            required={true}
            error={errors.name?.message}
            errorId="schedule-name-message"
          />
          <Input
            id="schedule-name"
            autoComplete="off"
            placeholder={localize('com_ui_schedule_name_placeholder')}
            aria-required={true}
            aria-invalid={errors.name != null}
            aria-describedby={errors.name ? 'schedule-name-message' : undefined}
            {...register('name', { required: localize('com_ui_field_required') })}
          />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <FieldLabel
              htmlFor="schedule-agent"
              label={localize('com_ui_agent')}
              required={true}
              error={errors.agent_id?.message}
              errorId="schedule-agent-message"
            />
            <Controller
              name="agent_id"
              control={control}
              rules={{ required: localize('com_ui_field_required') }}
              render={({ field }) => (
                <ControlCombobox
                  selectedValue={field.value}
                  displayValue={
                    agents.items.find((item) => item.value === field.value)?.label ?? ''
                  }
                  selectPlaceholder={localize('com_ui_select_agent')}
                  searchPlaceholder={localize('com_agents_search_name')}
                  setValue={(agentId) => {
                    if (agentId !== field.value) {
                      f.workspaces.changeAgent();
                      f.target.reset();
                    }
                    field.onChange(agentId);
                  }}
                  onBlur={field.onBlur}
                  disabled={f.target.fixed}
                  items={agents.items}
                  ariaLabel={localize('com_ui_agent')}
                  ariaInvalid={errors.agent_id != null}
                  ariaDescribedBy={errors.agent_id ? 'schedule-agent-message' : undefined}
                  selectId="schedule-agent"
                  isCollapsed={false}
                  showCarat={true}
                  placement="bottom-start"
                  portal={portal}
                  matchTriggerWidth={true}
                  variant="field"
                />
              )}
            />
          </div>
          <div className="flex min-w-0 flex-col gap-1" hidden={!projects.visible}>
            <FieldLabel
              htmlFor="schedule-project"
              label={localize('com_ui_project')}
              required={projects.required}
              error={errors.chatProjectId?.message}
              errorId="schedule-project-message"
            />
            {projects.pinnedId != null ? (
              /* Pinned by the operator: there is no choice to offer, so show the destination
                 rather than a disabled control the user would keep trying to open. */
              <div
                id="schedule-project"
                data-testid="schedule-project-pinned"
                className="border-border-light bg-surface-secondary text-text-secondary flex h-10 w-full items-center gap-2 rounded-xl border px-3 text-sm"
              >
                <Folder className="size-4 shrink-0" aria-hidden="true" />
                <span className="truncate">{projects.displayName(projects.pinnedId)}</span>
              </div>
            ) : (
              <Controller
                name="chatProjectId"
                control={control}
                // Only for a schedule this submit leaves ENABLED. The server waives the
                // requirement for a disabled row precisely so one auto-disabled for
                // `project_required` can still be renamed or tidied up. Read when the form
                // validates: a Controller keeps the rules it first rendered with, and the
                // Enabled switch can turn the requirement off after that.
                rules={{
                  validate: (value) =>
                    !projectRequired.current || !!value || localize('com_ui_field_required'),
                }}
                render={({ field }) => (
                  <ControlCombobox
                    selectedValue={field.value}
                    // Never `''` for a real id: that renders the placeholder, which reads as
                    // "No project" on a schedule that has one.
                    displayValue={field.value ? projects.displayName(field.value) : ''}
                    selectPlaceholder={localize(
                      projects.required ? 'com_ui_select_project' : 'com_ui_schedule_project_none',
                    )}
                    searchPlaceholder={localize('com_ui_search_projects')}
                    setValue={(projectId) => {
                      if (projectId !== field.value) f.target.reset();
                      field.onChange(projectId);
                    }}
                    disabled={f.target.fixed}
                    onBlur={field.onBlur}
                    items={projects.items}
                    SelectIcon={
                      <Folder className="text-text-secondary h-4 w-4" aria-hidden="true" />
                    }
                    ariaLabel={localize('com_ui_project')}
                    ariaInvalid={errors.chatProjectId != null}
                    ariaDescribedBy={errors.chatProjectId ? 'schedule-project-message' : undefined}
                    selectId="schedule-project"
                    isCollapsed={false}
                    showCarat={true}
                    placement="bottom-start"
                    portal={portal}
                    matchTriggerWidth={true}
                    variant="field"
                    onOpenChange={projects.onOpenChange}
                  />
                )}
              />
            )}
            {projects.pinnedId == null && projects.failed && (
              <p role="alert" className="text-text-secondary flex items-center gap-2 text-xs">
                {localize('com_ui_projects_load_error')}
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  onClick={projects.retry}
                  disabled={projects.retrying}
                >
                  {localize('com_ui_retry')}
                </Button>
              </p>
            )}
          </div>
        </div>
        <Destination f={f} portal={portal} />
      </div>
      <div data-page-field={dialog ? undefined : ''} className="flex min-h-0 flex-1 flex-col">
        <Controller
          name="prompt"
          control={control}
          rules={{ required: localize('com_ui_field_required') }}
          render={({ field }) => (
            <div className="flex min-h-0 flex-1 flex-col gap-1">
              <div className="flex min-h-9 items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <FieldLabel
                    htmlFor="schedule-prompt"
                    label={localize('com_ui_prompt')}
                    required={true}
                    error={errors.prompt?.message}
                    errorId="schedule-prompt-message"
                  />
                </div>
                <div ref={setActions} className="shrink-0" />
              </div>
              <VariableEditor
                id="schedule-prompt"
                label={localize('com_ui_prompt')}
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                inputRef={(element: HTMLTextAreaElement | null) => {
                  field.ref(element);
                  promptRef.current = element;
                }}
                placeholder={localize('com_ui_schedule_prompt_placeholder')}
                containerClassName="min-h-0 flex-1"
                className="min-h-[120px] flex-1 resize-none"
                labelClassName="sr-only"
                rows={4}
                required={true}
                invalid={errors.prompt != null}
                describedBy={errors.prompt ? 'schedule-prompt-message' : undefined}
                showVariables={false}
                portal={portal}
                actionsContainer={actions}
              />
              {fillsFields && (
                <Placeholders
                  onInsert={(placeholder) => {
                    const element = promptRef.current;
                    const value = field.value ?? '';
                    const start = element?.selectionStart ?? value.length;
                    const end = element?.selectionEnd ?? value.length;
                    field.onChange(value.slice(0, start) + placeholder + value.slice(end));
                    requestAnimationFrame(() => {
                      element?.focus();
                      const at = start + placeholder.length;
                      element?.setSelectionRange(at, at);
                    });
                  }}
                />
              )}
            </div>
          )}
        />
      </div>
    </Section>
  );
}
