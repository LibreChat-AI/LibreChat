import { useMemo } from 'react';
import { History } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Alert,
  EmptyState,
  Button,
  Checkbox,
  Chip,
  ControlCombobox,
  ErrorCard,
  Input,
  Label,
  MultiSelect,
  Radio,
  TooltipAnchor,
} from '@librechat/client';
import type {
  Subscription,
  SubscriptionActors,
  SubscriptionGroupBy,
} from 'librechat-data-provider';
import type { useEventForm } from './eventForm';
import type { TranslationKeys } from '~/hooks';
import {
  CHAT_RUNS,
  actorLabels,
  filterLabels,
  filterNotes,
  groupWords,
  ranWithoutTools,
  replyLabel,
  runLabel,
  runReason,
} from '~/components/SidePanel/Agents/Events/labels';
import { WorkspaceFields } from '~/components/SidePanel/Agents/Events/Workspaces';
import { ConnectionLabel, ProviderIcon } from '~/components/Events/Provider';
import Conditions from '~/components/SidePanel/Agents/Events/Conditions';
import { eventLabelOf, followOnlyNote, replyNote } from './eventForm';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import GuardedLink from '~/components/Workspace/Page/GuardedLink';
import { RowHead } from '~/components/Workspace/Page/Section';
import { activityHref } from '~/components/Workspace/paths';
import { useEventRuns } from '~/data-provider/Events';
import { useClockFormat, useLocalize } from '~/hooks';
import { getMessageTimestamp } from '~/utils';
import { classifyRun } from './activityRows';

export const fieldLabel = 'text-text-primary text-sm font-semibold';

export type EventFormModel = ReturnType<typeof useEventForm>;

/** Connection picker on create, or a status summary card on edit. */
export function EventConnectionField({
  id,
  f,
  portal = true,
  agentField = false,
  fault = false,
  page = false,
}: {
  id: string;
  f: EventFormModel;
  portal?: boolean;
  agentField?: boolean;
  fault?: boolean;
  page?: boolean;
}) {
  const localize = useLocalize();
  const items = useMemo(
    () =>
      f.connectionItems.map((item) => ({
        label: item.label,
        value: item.value,
        icon: <ProviderIcon provider={item.provider} />,
      })),
    [f.connectionItems],
  );

  if (!f.isNew && !f.replacing) {
    const status = f.choice?.status;
    return (
      <div className="border-border-light bg-surface-secondary flex items-center gap-2 rounded-lg border px-3 py-2">
        <span className="text-text-primary min-w-0 flex-1 truncate text-sm">
          <ConnectionLabel connection={f.choice} />
        </span>
        {!fault && f.choice != null && (
          <Chip tone={status === 'suspended' ? 'warning' : 'success'} className="shrink-0">
            {localize(
              status === 'suspended'
                ? 'com_ui_events_connection_suspended'
                : 'com_ui_automations_connected',
            )}
          </Chip>
        )}
      </div>
    );
  }

  const hint = f.current?.enabled
    ? 'com_ui_events_replace_connection'
    : 'com_ui_events_replace_paused';
  return (
    <>
      {f.replacing && (
        <Alert variant="warning">
          {localize(items.length === 0 ? 'com_ui_events_connect_first' : hint)}
        </Alert>
      )}
      <div data-agent-field={agentField ? '' : undefined} className="flex flex-col gap-1.5">
        <Label htmlFor={`${id}-connection`} variant="secondary">
          <span className={page ? fieldLabel : undefined}>
            {localize('com_ui_events_connection')}
          </span>
        </Label>
        <ControlCombobox
          selectedValue={f.replacing && f.choice == null ? '' : f.connection}
          displayValue={items.find((item) => item.value === f.connection)?.label ?? ''}
          selectPlaceholder={localize('com_ui_events_connection_pick')}
          searchPlaceholder={localize('com_ui_events_connection_pick')}
          setValue={f.setConnection}
          items={items}
          ariaLabel={localize('com_ui_events_connection')}
          selectId={`${id}-connection`}
          isCollapsed={false}
          showCarat={true}
          placement="bottom-start"
          portal={portal}
          matchTriggerWidth={true}
          variant="field"
        />
      </div>
    </>
  );
}

/** Lossless multi-event selector backed by `@librechat/client` `MultiSelect`. */
export function EventTypeField({
  f,
  page = false,
  disabled,
  agentField = false,
}: {
  f: EventFormModel;
  page?: boolean;
  disabled?: boolean;
  agentField?: boolean;
}) {
  const localize = useLocalize();
  const items = useMemo(
    () =>
      f.offeredEvents.map((value) => ({
        value,
        label: eventLabelOf(value, localize),
      })),
    [f.offeredEvents, localize],
  );
  const label = localize(page ? 'com_ui_trigger_when' : 'com_ui_events_listen');
  const agentLabel = agentField ? 'mb-0' : undefined;
  const selectedSummary = useMemo(
    () => f.events.map((value) => eventLabelOf(value, localize)).join(', '),
    [f.events, localize],
  );

  return (
    <div data-agent-field={agentField ? 'events' : undefined} className="flex flex-col gap-1.5">
      {page && (
        <span aria-hidden className={fieldLabel}>
          {label}
        </span>
      )}
      <MultiSelect
        className={agentField ? 'contents' : undefined}
        labelClassName={page ? 'sr-only' : agentLabel}
        items={items}
        label={label}
        placeholder={localize('com_ui_automations_event_pick')}
        selectedValues={f.events}
        setSelectedValues={f.setEvents}
        disabled={disabled}
        showSelectedValues={true}
        showItemCheckboxes={true}
        variant="field"
        renderSelectedValues={(values, placeholder) => {
          if (values.length === 0) {
            return placeholder;
          }
          if (page) return selectedSummary;
          if (values.length === 1) {
            return eventLabelOf(values[0], localize);
          }
          return localize('com_ui_automations_events_selected', { count: values.length });
        }}
      />
      {!page && f.events.length > 1 && (
        <p className="text-text-secondary text-xs break-words">{selectedSummary}</p>
      )}
    </div>
  );
}

/** Actor rules, bots toggle, legacy filters, and structured event conditions. */
export function EventConditionsFields({
  id,
  f,
  page = false,
  portal = true,
}: {
  id: string;
  f: EventFormModel;
  page?: boolean;
  portal?: boolean;
}) {
  const localize = useLocalize();
  const filters = f.shape.filters.filter((key) => !page || key !== 'repositories');
  return (
    <div className="flex flex-col gap-4">
      <div className="space-y-2">
        <span
          id={`${id}-actors`}
          className={page ? fieldLabel : 'text-text-primary block text-xs font-medium'}
        >
          {localize('com_ui_events_actors')}
        </span>
        <Radio
          aria-labelledby={`${id}-actors`}
          buttonClassName={
            page
              ? 'h-auto! min-h-9 max-w-full [&>span]:whitespace-normal [&>span]:wrap-anywhere'
              : undefined
          }
          value={f.actors}
          onChange={(value) => f.setPicked(value as SubscriptionActors)}
          options={f.rules.map((value) => ({
            value,
            label: localize(actorLabels[value]),
          }))}
          wrap
        />
        {f.undecided && (
          <p data-testid="event-actors-note" className="text-text-secondary text-xs">
            {localize('com_ui_events_actors_undecided', {
              0: localize(actorLabels[f.actors]),
            })}
          </p>
        )}
        {f.shape.bots && (
          <div className="flex items-center gap-2 pt-1">
            <Checkbox
              id={`${id}-bots`}
              checked={f.bots}
              aria-labelledby={`${id}-bots-label`}
              onCheckedChange={(checked) => f.setBots(checked === true)}
            />
            <Label id={`${id}-bots-label`} htmlFor={`${id}-bots`} className="text-sm">
              {localize('com_ui_events_bots')}
            </Label>
          </div>
        )}
      </div>

      {filters.length > 0 && (
        <fieldset className="min-w-0 space-y-2">
          <legend className={page ? fieldLabel : 'text-text-primary text-xs font-medium'}>
            {localize('com_ui_events_filters')}
          </legend>
          {filters.map((key) => {
            const note: TranslationKeys | undefined =
              key === 'repositories' &&
              f.choice?.kind === 'github_token' &&
              f.actors === 'write' &&
              f.filters[key]?.includes('/*')
                ? 'com_ui_events_private_organization'
                : filterNotes[key];
            return (
              <div key={key} className="space-y-1">
                <Label htmlFor={`${id}-${key}`} variant="secondary">
                  <span className={page ? fieldLabel : undefined}>
                    {localize(filterLabels[key])}
                  </span>
                </Label>
                <Input
                  id={`${id}-${key}`}
                  value={f.filters[key]}
                  onChange={(event) =>
                    f.setFilters((current) => ({ ...current, [key]: event.target.value }))
                  }
                  aria-describedby={note ? `${id}-${key}-note` : undefined}
                />
                {note && (
                  <p id={`${id}-${key}-note`} className="text-text-secondary text-xs">
                    {localize(note)}
                  </p>
                )}
              </div>
            );
          })}
          <p className="text-text-secondary text-xs">{localize('com_ui_events_filters_note')}</p>
        </fieldset>
      )}

      {f.conditional && (
        <Conditions
          id={`${id}-conditions`}
          events={f.events}
          draft={f.conditions}
          onChange={f.setConditions}
          limit={f.limit}
          portal={portal}
        />
      )}
    </div>
  );
}

/** Code workspaces, watch, conversation grouping, gather window, and reply-back controls. */
export function EventDeliveryFields({
  id,
  f,
  page = false,
  readOnly,
}: {
  id: string;
  f: EventFormModel;
  page?: boolean;
  readOnly: boolean;
}) {
  const localize = useLocalize();
  const agentEntry = f.current?.madeBy === 'agent';
  /** The agent's own entry only ever adds to the chats that follow: nothing to choose. */
  const follows = agentEntry && f.current?.group?.only === true;
  const onlyNote = followOnlyNote({
    followable: f.shape.watch,
    only: f.only,
    watch: f.watch,
    agentEntry,
  });
  return (
    <div className="flex flex-col gap-4">
      {f.shape.codeWorkspaces === true && f.agentId !== '' && (
        <WorkspaceFields
          agentId={f.agentId}
          selections={f.workspaces}
          editing={f.choosing}
          onEdit={f.setChoosing}
          readOnly={readOnly}
          onChange={(next) => {
            f.setWorkspaces(next);
            f.setChoosing(false);
          }}
        />
      )}

      {f.shape.watch && (
        <div className="flex items-start gap-2">
          <Checkbox
            id={`${id}-watch`}
            checked={f.watch}
            aria-labelledby={`${id}-watch-label`}
            onCheckedChange={(checked) => f.setWatch(checked === true)}
          />
          <Label id={`${id}-watch-label`} htmlFor={`${id}-watch`} className="text-sm">
            {localize('com_ui_events_allow_watch')}
          </Label>
        </div>
      )}

      {f.groups != null && f.group != null && !follows && (
        <fieldset
          data-testid="event-group"
          className="space-y-2"
          /* While only followed chats get events, what a grouping starts is not true. */
          aria-describedby={f.group.only === true ? undefined : `${id}-group-note`}
        >
          <legend className={page ? fieldLabel : 'text-text-primary text-xs font-medium'}>
            {localize('com_ui_events_group')}
          </legend>
          {!page && (
            <>
              <span id={`${id}-group-by`} className="text-text-secondary block text-xs">
                {localize('com_ui_events_group_by')}
              </span>
              <Radio
                aria-labelledby={`${id}-group-by`}
                value={f.group.by}
                onChange={(value) => f.setBy(value as SubscriptionGroupBy)}
                options={f.groups.map((value) => ({
                  value,
                  label: localize(groupWords(value, f.provider).label),
                }))}
                wrap
              />
            </>
          )}
          {f.group.only !== true && f.groups.includes(f.group.by) && (
            <p id={`${id}-group-note`} className="text-text-secondary text-xs">
              {localize(groupWords(f.group.by, f.provider).note)}
            </p>
          )}
          <div className="flex items-start gap-2 pt-1">
            <Checkbox
              id={`${id}-only`}
              checked={f.only}
              disabled={!f.onlyOffered}
              aria-labelledby={`${id}-only-label`}
              aria-describedby={onlyNote == null ? undefined : `${id}-only-note`}
              onCheckedChange={(checked) => f.setOnly(checked === true)}
            />
            <Label id={`${id}-only-label`} htmlFor={`${id}-only`} className="text-sm">
              {localize('com_ui_events_group_only')}
            </Label>
          </div>
          {onlyNote != null && (
            <p id={`${id}-only-note`} className="text-text-secondary text-xs">
              {localize(onlyNote)}
            </p>
          )}
        </fieldset>
      )}

      {f.shape.window && (
        <div className="space-y-2">
          <Label htmlFor={`${id}-window`} variant="secondary">
            <span className={page ? fieldLabel : undefined}>
              {localize('com_ui_events_window')}
            </span>
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id={`${id}-window`}
              type="text"
              inputMode="decimal"
              value={f.wait}
              className="w-28"
              onChange={(event) => f.setWait(event.target.value)}
              aria-invalid={f.interval === undefined}
              aria-describedby={`${id}-window-unit ${id}-window-note`}
            />
            <span id={`${id}-window-unit`} className="text-text-secondary text-sm">
              {localize('com_ui_events_window_unit')}
            </span>
          </div>
          <p id={`${id}-window-note`} className="text-text-secondary text-xs">
            {localize(
              f.groupWindow ? 'com_ui_events_window_group_note' : 'com_ui_events_window_note',
            )}
          </p>
          {f.canGather && (
            <div className="flex items-start gap-2">
              <Checkbox
                id={`${id}-group-window`}
                aria-labelledby={`${id}-group-window-label`}
                checked={f.groupWindow}
                disabled={f.interval == null || f.interval.ms === 0}
                onCheckedChange={(checked) => {
                  f.setAcross(checked === true);
                  if (checked === true) f.setReply(false);
                }}
              />
              <Label
                id={`${id}-group-window-label`}
                htmlFor={`${id}-group-window`}
                className="text-sm"
              >
                {localize('com_ui_events_window_group')}
              </Label>
            </div>
          )}
        </div>
      )}

      {f.shape.reply != null && (
        <fieldset
          data-testid="event-after"
          className="space-y-2"
          aria-describedby={`${id}-reply-note`}
        >
          <div className="flex items-start gap-2">
            <Checkbox
              id={`${id}-reply`}
              checked={f.shape.reply && !f.groupWindow && f.reply}
              disabled={!f.shape.reply || f.groupWindow}
              aria-labelledby={`${id}-reply-label`}
              onCheckedChange={(checked) => f.setReply(checked === true)}
            />
            <Label id={`${id}-reply-label`} htmlFor={`${id}-reply`} className="text-sm">
              {localize('com_ui_events_reply')}
            </Label>
          </div>
          <p id={`${id}-reply-note`} className="text-text-secondary text-xs">
            {localize(replyNote(f.shape.reply, f.groupWindow))}
          </p>
          {f.shape.reply && f.provider === 'linear' && (
            <p className="text-text-secondary text-xs">
              {localize('com_ui_events_reply_session_note')}
            </p>
          )}
        </fieldset>
      )}
    </div>
  );
}

/** Recent runs with a link to Activity. */
export function EventRecentRuns({
  subscription,
  headingId,
  page = false,
}: {
  subscription: Subscription;
  headingId: string;
  /** On the full page the heading is a row like the others of its section. */
  page?: boolean;
}) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const runs = useEventRuns(subscription.id, 3);
  const failure = useQueryFailure(runs, subscription.id);
  const items = runs.data ?? [];
  const title = localize('com_ui_automations_recent_runs');
  const all = (
    <Button asChild variant={page ? 'ghost' : 'section-add'} size="xs">
      <GuardedLink
        to={activityHref(`automation=${encodeURIComponent(`event:${subscription.id}`)}`)}
      >
        {localize(page ? 'com_ui_events_activity' : 'com_ui_automations_view_all')}
      </GuardedLink>
    </Button>
  );

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1.5">
      {page ? (
        <RowHead id={headingId} label={title}>
          {all}
        </RowHead>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <Label id={headingId} variant="section">
            {title}
          </Label>
          {all}
        </div>
      )}
      {runs.isLoading && !failure && (
        <p role="status" className="text-text-secondary text-xs">
          {localize('com_ui_events_run_loading')}
        </p>
      )}
      {failure && (
        <ErrorCard
          inline
          message={localize('com_ui_events_run_load_error')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {!runs.isLoading && !failure && items.length === 0 && (
        <EmptyState icon={History} title={localize('com_ui_events_run_none')} />
      )}
      {items.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {items.map((run, index) => {
            const reason = runReason(run);
            const fired = getMessageTimestamp(run.firedAt, i18n.language, hour12);
            const statusText = localize(runLabel(run));
            const conversation = CHAT_RUNS.has(run.status) ? run.conversationId : undefined;
            const { tone } = classifyRun(run);
            return (
              <li
                key={run.key}
                data-testid={index === 0 ? 'event-last-run' : undefined}
                className="flex flex-col gap-0.5 py-0.5 text-xs"
              >
                <div className="flex items-center gap-2">
                  <Chip tone={ranWithoutTools(run) ? 'warning' : tone}>{statusText}</Chip>
                  {conversation && (
                    <Button asChild variant="ghost" size="xs">
                      <GuardedLink
                        to={`/c/${encodeURIComponent(conversation)}`}
                        className="text-text-primary no-underline"
                      >
                        {localize('com_ui_automations_open_chat')}
                      </GuardedLink>
                    </Button>
                  )}
                  {fired != null && (
                    <TooltipAnchor
                      description={fired.absolute}
                      render={
                        <time
                          dateTime={fired.iso}
                          className="text-text-secondary ms-auto shrink-0 whitespace-nowrap tabular-nums"
                        >
                          {fired.relative}
                        </time>
                      }
                    />
                  )}
                </div>
                {reason != null && <p className="text-text-secondary">{localize(reason)}</p>}
                {run.reply != null && (
                  <p
                    data-testid={index === 0 ? 'event-last-reply' : undefined}
                    className="text-text-secondary"
                  >
                    {localize(replyLabel(run.reply))}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
