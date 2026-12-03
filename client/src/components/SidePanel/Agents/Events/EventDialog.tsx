import { useId, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Input,
  Label,
  Radio,
  Button,
  Spinner,
  Checkbox,
  Textarea,
  OGDialog,
  ControlCombobox,
  OGDialogTemplate,
} from '@librechat/client';
import {
  SUBSCRIPTION_WINDOW_MAX_MS,
  subscriptionFilterKeys,
  supportsGroupWindow,
  refusedPlaceholders,
  subscriptionActors,
  AGENT_EVENT_TYPES,
} from 'librechat-data-provider';
import type {
  SubscriptionFilterKey,
  SubscriptionGroupBy,
  SubscriptionFilters,
  SubscriptionActors,
  SubscriptionWindow,
  SubscriptionShape,
  SubscriptionGroup,
  SubscriptionAction,
  SubscriptionWhen,
  ConnectionChoice,
  CodeWorkspaceSelection,
  AgentEventType,
  Subscription,
} from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type { TranslationKeys } from '~/hooks';
import type { Step } from './steps';
import {
  groupWords,
  actorLabels,
  eventLabels,
  filterNotes,
  filterLabels,
  eventErrorMessage,
} from './labels';
import { ConnectionLabel, ProviderIcon, useConnectionText } from '~/components/Events/Provider';
import { useEventSubscriptionMutations, useEventRuleLimit } from '~/data-provider/Events';
import Conditions, { draftFrom, whenFrom } from './Conditions';
import { STEPS, stepTitles } from './steps';
import Placeholders from './Placeholders';
import Workspaces from './Workspaces';
import { useLocalize } from '~/hooks';

/**
 * What the dialog offers where the server does not say what a connection's subscriptions may
 * set: what it offered before servers said, a repository host's settings.
 */
const ASSUMED: SubscriptionShape = {
  filters: ['repositories', 'branches', 'labels'],
  actors: [...subscriptionActors],
  bots: true,
  window: true,
  watch: true,
};

/** The text of every filter field, rendered or not. */
type FilterText = Record<SubscriptionFilterKey, string>;

/** A comma-separated field as the list it stands for. */
const list = (text: string): string[] =>
  text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

/** A stored list as its field shows it. */
const shown = (values?: string[]) => values?.join(', ') ?? '';

/**
 * The filters the fields stand for. Only the dimensions in `rendered` are read from their
 * fields; every other dimension the subscription stores is kept as it is, so a save never
 * drops a filter the dialog does not show. A field the owner left as it was keeps the stored
 * list unchanged too, so a value that holds a comma is not split by a save that never touched
 * it.
 */
export function filtersFrom(
  text: Partial<FilterText>,
  rendered: readonly SubscriptionFilterKey[],
  stored?: SubscriptionFilters,
): SubscriptionFilters | null {
  const filters: SubscriptionFilters = {};
  for (const key of subscriptionFilterKeys) {
    const kept = stored?.[key];
    if (!rendered.includes(key)) {
      if (kept?.length) filters[key] = kept;
      continue;
    }
    const field = text[key] ?? '';
    const values = kept && field === shown(kept) ? kept : list(field);
    if (values.length) filters[key] = values;
  }
  return Object.keys(filters).length ? filters : null;
}

/** A stored window as its field shows it, in seconds: 1500 ms reads `1.5`. */
export const seconds = (stored?: SubscriptionWindow) =>
  stored == null ? '' : String(stored.ms / 1000);

/**
 * The window a seconds field stands for: `null` for an empty field, which leaves the
 * deployment's setting to apply, and `undefined` for anything that is not a number of seconds
 * that comes to whole milliseconds, from 0 to the longest a subscription may wait.
 *
 * A field the owner left as it was keeps the stored window whatever it holds, so a save that
 * never touched it neither rewrites the window nor is held up by it.
 */
export function windowFrom(
  text: string,
  stored?: SubscriptionWindow,
): SubscriptionWindow | null | undefined {
  if (text === seconds(stored)) return stored ?? null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const match = /^(\d{0,6})(?:\.(\d+))?$/.exec(trimmed);
  if (match == null) return undefined;
  const [, whole, decimals = ''] = match;
  // Trailing zeros say nothing: `1.5000` is 1500 ms, `1.0005` is half a millisecond too many.
  const fraction = decimals.replace(/0+$/, '');
  if (fraction.length > 3) return undefined;
  const ms = Number(whole || '0') * 1000 + Number(fraction.padEnd(3, '0'));
  return ms <= SUBSCRIPTION_WINDOW_MAX_MS ? { ms } : undefined;
}

/**
 * The actor rules the dialog offers: those the deployment can decide, in their usual order,
 * and the one the subscription stores even where it cannot. Every rule while the deployment
 * has not said which it decides.
 */
export function offeredRules(
  decided: readonly SubscriptionActors[] | undefined,
  stored?: SubscriptionActors,
): SubscriptionActors[] {
  return subscriptionActors.filter(
    (rule) => decided == null || decided.includes(rule) || rule === stored,
  );
}

/** The rule a new subscription starts on: write access, or the first one offered. */
function firstRule(accepted: readonly SubscriptionActors[] | undefined): SubscriptionActors {
  return accepted == null || accepted.includes('write') ? 'write' : (accepted[0] ?? 'write');
}

/**
 * The actor rules a connection's subscriptions accept, held to those the deployment can
 * decide where it says which; every rule the connection accepts where it does not.
 */
export function acceptedRules(
  shape: SubscriptionShape,
  decided: readonly SubscriptionActors[] | undefined,
): SubscriptionActors[] {
  return decided == null ? shape.actors : shape.actors.filter((rule) => decided.includes(rule));
}

type Fields = Pick<Subscription, 'events' | 'prompt' | 'actors' | 'bots' | 'watch'> & {
  filters: SubscriptionFilters | null;
  window: SubscriptionWindow | null;
  codeWorkspaces?: CodeWorkspaceSelection[] | null;
  when: SubscriptionWhen | null;
  group?: SubscriptionGroup | null;
  /** Absent where the server offers no reply: then it is neither shown nor sent. */
  after?: SubscriptionAction[] | null;
};

/** Whether a subscription's actions post its runs' answers back. */
export const replying = (after?: readonly SubscriptionAction[] | null): boolean =>
  after?.some((action) => action.kind === 'reply') === true;

/**
 * The actions a save stands for: replying or not, beside any other action stored, which the
 * dialog does not show and keeps. `undefined` where the server offers no reply.
 */
export function afterFrom(
  offered: boolean | undefined,
  reply: boolean,
  subscription?: Pick<Subscription, 'after'>,
): SubscriptionAction[] | null | undefined {
  if (offered !== true) return undefined;
  const kept = (subscription?.after ?? []).filter((action) => action.kind !== 'reply');
  const actions: SubscriptionAction[] = reply ? [...kept, { kind: 'reply' }] : kept;
  return actions.length > 0 ? actions : null;
}

/**
 * How a subscription's runs are grouped before the owner picks: a new one the provider's
 * first grouping, and a stored one what it stores, which for one stored before grouping is one
 * conversation per event, as it runs.
 */
export function groupedBy(
  offered: readonly SubscriptionGroupBy[],
  subscription?: Pick<Subscription, 'group'>,
): SubscriptionGroupBy {
  if (subscription == null) return offered[0] ?? 'event';
  return subscription.group?.by ?? 'event';
}

/**
 * The grouping a save stands for, or `undefined` where the server offers none, which then is
 * neither shown nor sent. A grouping the owner did not pick keeps what is stored, even one the
 * dialog cannot name, so a save that never touched it does not rewrite it.
 */
export function groupFrom(
  offered: readonly SubscriptionGroupBy[] | undefined,
  picked: SubscriptionGroupBy | undefined,
  only: boolean,
  subscription?: Pick<Subscription, 'group'>,
): SubscriptionGroup | undefined {
  if (offered == null || offered.length === 0) return undefined;
  const preferred = picked ?? groupedBy(offered, subscription);
  // A new subscription's choice its connection does not offer, as after picking another
  // connection, gives way to the first one it does.
  const by = subscription == null && !offered.includes(preferred) ? offered[0] : preferred;
  return only ? { by, only: true } : { by };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Filters with their dimensions in one order, so the same filters always compare equal. */
const ordered = (filters?: SubscriptionFilters | null) =>
  filters == null
    ? null
    : Object.fromEntries(
        subscriptionFilterKeys.flatMap((key) => (filters[key] ? [[key, filters[key]]] : [])),
      );

/**
 * Conditions in one form whatever order their keys and rules were stored in: how they match,
 * and each rule's field, comparison and value. Two that hold for the same events compare equal,
 * so a save that changed none of them does not send them, which would leave the grant behind.
 */
const canonical = (when?: SubscriptionWhen | null) =>
  when == null
    ? null
    : {
        match: when.match,
        rules: when.rules
          .map(({ field, op, value }) => JSON.stringify([field, op, value ?? null]))
          .sort(),
      };

/** The fields an edit changes, or `null` when it changes none. */
export function changes(current: Subscription, next: Fields): Partial<Fields> | null {
  const patch: Partial<Fields> = {};
  if (!same([...current.events].sort(), [...next.events].sort())) patch.events = next.events;
  if (current.prompt !== next.prompt) patch.prompt = next.prompt;
  if (current.actors !== next.actors) patch.actors = next.actors;
  if (current.bots !== next.bots) patch.bots = next.bots;
  if (current.watch !== next.watch) patch.watch = next.watch;
  if (!same(ordered(current.filters), ordered(next.filters))) patch.filters = next.filters;
  if (!same(current.window, next.window)) patch.window = next.window;
  if (next.codeWorkspaces !== undefined && !same(current.codeWorkspaces, next.codeWorkspaces)) {
    patch.codeWorkspaces = next.codeWorkspaces;
  }
  if (!same(canonical(current.when), canonical(next.when))) patch.when = next.when;
  // A stored subscription with no grouping has one conversation per event, and the dialog
  // shows it as such: saving that unchanged writes nothing.
  const grouped = current.group ?? { by: 'event' };
  if (next.group != null && !same(grouped, next.group)) patch.group = next.group;
  if (next.after !== undefined && !same(current.after ?? null, next.after))
    patch.after = next.after;
  return Object.keys(patch).length ? patch : null;
}

function replyNote(offered: boolean, across: boolean): TranslationKeys {
  if (!offered) return 'com_ui_events_reply_unavailable';
  return across ? 'com_ui_events_reply_group_window' : 'com_ui_events_reply_note';
}

/** The steps the dialog edits, in pipeline order; tool access has a dialog of its own. */
const DIALOG_STEPS: readonly Step[] = STEPS.filter((step) => step !== 'tools');

function titleId(id: string, step: Step): string {
  return `${id}-step-${step}-title`;
}

/** One step of the pipeline: a titled section the navigator and a card's chip can move to. */
function Section({ id, step, children }: { id: string; step: Step; children: React.ReactNode }) {
  const localize = useLocalize();
  return (
    <section
      data-step={step}
      aria-labelledby={titleId(id, step)}
      className="border-border-light space-y-3 border-t pt-3"
    >
      <h3
        id={titleId(id, step)}
        tabIndex={-1}
        className="text-text-primary scroll-mt-2 text-sm font-semibold outline-hidden"
      >
        {localize(stepTitles[step])}
      </h3>
      {children}
    </section>
  );
}

/** Creates a subscription on the agent, or edits one: what it listens for and what it asks. */
export default function EventDialog({
  agentId,
  subscription,
  connections,
  decided,
  placeholders = false,
  section,
  onOpenChange,
  triggerRef,
}: {
  agentId: string;
  /** Absent, a new one is made. */
  subscription?: Subscription;
  connections: ConnectionChoice[];
  /** The actor rules this deployment can hold an event to; every rule where it does not say. */
  decided?: readonly SubscriptionActors[];
  /** Whether the server fills in `{{field}}` placeholders; one that does not keeps them. */
  placeholders?: boolean;
  /** The step to open on, as a card's chip asks; absent, the dialog opens at its top. */
  section?: Step;
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const id = useId();
  /** Moves to a step: its title scrolls into view and takes focus, so it is read out. */
  const jump = (step: Step) => {
    const title = document.getElementById(titleId(id, step));
    title?.scrollIntoView?.({ block: 'start' });
    title?.focus({ preventScroll: true });
  };
  /** Opened on a step, the dialog's first focus is that step's title instead of its first field. */
  const onOpenAutoFocus = (event: Event) => {
    if (section == null || section === 'tools') return;
    event.preventDefault();
    jump(section);
  };
  const { create, update } = useEventSubscriptionMutations(agentId);
  const mutation = subscription ? update : create;
  const [connection, setConnection] = useState(
    subscription?.connection ?? (connections.length === 1 ? connections[0].id : ''),
  );
  const [events, setEvents] = useState<string[]>(subscription?.events ?? []);
  const [prompt, setPrompt] = useState(subscription?.prompt ?? '');
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const [picked, setPicked] = useState<SubscriptionActors | undefined>(subscription?.actors);
  const [bots, setBots] = useState(subscription?.bots ?? false);
  const [watch, setWatch] = useState(subscription?.watch ?? false);
  const [wait, setWait] = useState(() => seconds(subscription?.window));
  const [across, setAcross] = useState(subscription?.window?.scope === 'group');
  const [workspaces, setWorkspaces] = useState(subscription?.codeWorkspaces ?? null);
  const [choosing, setChoosing] = useState(false);
  const [conditions, setConditions] = useState(() => draftFrom(subscription?.when));
  const limit = useEventRuleLimit(agentId);
  const [by, setBy] = useState<SubscriptionGroupBy | undefined>();
  const [only, setOnly] = useState(subscription?.group?.only === true);
  const [reply, setReply] = useState(() => replying(subscription?.after));
  const [filters, setFilters] = useState<FilterText>(
    () =>
      Object.fromEntries(
        subscriptionFilterKeys.map((key) => [key, shown(subscription?.filters?.[key])]),
      ) as FilterText,
  );

  const choice = connections.find((option) => option.id === connection);
  const provider = choice?.provider ?? 'github';
  // What a subscription on the chosen connection may set, as the server says. Nothing else is
  // offered, so a save is never one the server refuses for its provider.
  const shape = choice?.shape ?? ASSUMED;
  const offered = useMemo(
    () => AGENT_EVENT_TYPES.filter((type) => type.startsWith(`${provider}.`)),
    [provider],
  );
  const text = useConnectionText();
  // Each connection is named with its provider, so a GitHub account, a Linear workspace and a
  // webhook source of the same name are told apart.
  const items = useMemo(
    () =>
      connections.map((option) => ({
        label: text(option),
        value: option.id,
        icon: <ProviderIcon provider={option.provider} />,
      })),
    [connections, text],
  );
  // A rule the deployment cannot decide starts no run, so it is not offered as a choice. One a
  // subscription already stores stays, selected, with a note: the owner sees what is stored
  // and can move off it, and saving another field does not change it behind their back.
  const accepted = acceptedRules(shape, decided);
  const rules = offeredRules(accepted, subscription?.actors);
  // A choice the chosen connection does not accept, as after picking another connection,
  // gives way to the first rule it does.
  const actors = picked != null && rules.includes(picked) ? picked : firstRule(accepted);
  const undecided = decided != null && !decided.includes(actors);
  // A setting the provider refuses is neither shown nor sent: a new subscription leaves it
  // off, and an edit leaves what is stored.
  const interval = shape.window
    ? windowFrom(wait, subscription?.window)
    : (subscription?.window ?? null);
  // Instructions that place a text field are refused by a server that fills fields in.
  const refused = placeholders && refusedPlaceholders(prompt, provider).length > 0;
  // Conditions are offered only where the server says it holds them: one that does not know
  // them refuses a subscription that sets any. Where they are not offered, what is stored stays.
  const conditional = shape.conditions === true;
  const when = conditional ? whenFrom(conditions, events) : (subscription?.when ?? null);
  // A server that offers no grouping predates it: nothing about it is shown or sent.
  const groups = shape.groups;
  const group = groupFrom(groups, by, only, subscription);
  const canGather = shape.groupWindow === true && supportsGroupWindow(group?.by);
  const groupWindow = canGather && across && interval != null && interval.ms > 0;
  const span: SubscriptionWindow | null | undefined =
    interval != null && shape.groupWindow === true
      ? { ms: interval.ms, ...(groupWindow && { scope: 'group' }) }
      : interval;
  // A server that posts no replies says nothing of them: nothing is shown or sent.
  const after = afterFrom(shape.reply, !groupWindow && reply, subscription);
  const ready =
    connection !== '' &&
    events.length > 0 &&
    prompt.trim() !== '' &&
    span !== undefined &&
    !refused &&
    when !== undefined &&
    !choosing;

  /** Puts a placeholder where the caret is, or over the selection, and keeps the caret after it. */
  const insert = (placeholder: string) => {
    const field = promptRef.current;
    const start = field?.selectionStart ?? prompt.length;
    const end = field?.selectionEnd ?? prompt.length;
    setPrompt(prompt.slice(0, start) + placeholder + prompt.slice(end));
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(start + placeholder.length, start + placeholder.length);
    });
  };

  const save = () => {
    if (!ready || span === undefined || when === undefined || mutation.isLoading) return;
    const fields = {
      events,
      prompt: prompt.trim(),
      actors,
      bots: shape.bots ? bots : (subscription?.bots ?? false),
      watch: shape.watch ? watch : (subscription?.watch ?? false),
    };
    const onSuccess = () => onOpenChange(false);
    if (subscription) {
      // Only what changed is sent: any edit but turning it off or on leaves the grant behind.
      const patch = changes(subscription, {
        ...fields,
        filters: filtersFrom(filters, shape.filters, subscription.filters),
        window: span,
        ...(shape.codeWorkspaces === true && { codeWorkspaces: workspaces }),
        when,
        group,
        after,
      });
      if (!patch) {
        onSuccess();
        return;
      }
      update.mutate(
        { id: subscription.id, payload: { ...patch, expectedRevision: subscription.revision } },
        { onSuccess },
      );
      return;
    }
    const chosen = filtersFrom(filters, shape.filters);
    create.mutate(
      {
        ...fields,
        connection,
        agentId,
        ...(chosen && { filters: chosen }),
        ...(span && { window: span }),
        ...(shape.codeWorkspaces === true && workspaces != null && { codeWorkspaces: workspaces }),
        ...(when && { when }),
        ...(group != null && { group }),
        ...(after != null && { after }),
      },
      { onSuccess },
    );
  };

  const toggle = (type: AgentEventType, on: boolean) =>
    setEvents((current) =>
      on ? [...current.filter((value) => value !== type), type] : current.filter((v) => v !== type),
    );

  return (
    <OGDialog open onOpenChange={onOpenChange} triggerRef={triggerRef}>
      <OGDialogTemplate
        title={localize(subscription ? 'com_ui_events_edit' : 'com_ui_events_add')}
        onOpenAutoFocus={onOpenAutoFocus}
        className="w-11/12 max-w-lg"
        main={
          <form
            id={`${id}-form`}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              // React carries a submit through the portal to the agent form around the panel.
              event.stopPropagation();
              save();
            }}
          >
            <nav aria-label={localize('com_ui_events_steps')}>
              <ol className="flex flex-wrap gap-1">
                {DIALOG_STEPS.map((step) => (
                  <li key={step}>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-step={step}
                      onClick={() => jump(step)}
                    >
                      {localize(stepTitles[step])}
                    </Button>
                  </li>
                ))}
              </ol>
            </nav>
            <Section id={id} step="source">
              <div className="space-y-2">
                <Label htmlFor={`${id}-connection`}>{localize('com_ui_events_connection')}</Label>
                {subscription ? (
                  <p id={`${id}-connection`} className="text-text-primary text-sm">
                    <ConnectionLabel connection={choice} />
                  </p>
                ) : (
                  <ControlCombobox
                    selectedValue={connection}
                    displayValue={items.find((item) => item.value === connection)?.label ?? ''}
                    selectPlaceholder={localize('com_ui_events_connection_pick')}
                    searchPlaceholder={localize('com_ui_events_connection_pick')}
                    setValue={setConnection}
                    items={items}
                    ariaLabel={localize('com_ui_events_connection')}
                    selectId={`${id}-connection`}
                    isCollapsed={false}
                    showCarat={true}
                    placement="bottom-start"
                    // The dialog traps focus, so a popover portaled to the body could not be used.
                    portal={false}
                    matchTriggerWidth={true}
                    variant="field"
                  />
                )}
              </div>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">{localize('com_ui_events_listen')}</legend>
                {offered.map((type) => (
                  <div key={type} className="flex items-center gap-2">
                    <Checkbox
                      id={`${id}-${type}`}
                      checked={events.includes(type)}
                      aria-labelledby={`${id}-${type}-label`}
                      onCheckedChange={(checked) => toggle(type, checked === true)}
                    />
                    <Label id={`${id}-${type}-label`} htmlFor={`${id}-${type}`} className="text-sm">
                      {localize(eventLabels[type])}
                    </Label>
                  </div>
                ))}
              </fieldset>
            </Section>
            <Section id={id} step="conditions">
              <div className="space-y-2">
                <span id={`${id}-actors`} className="text-sm font-medium">
                  {localize('com_ui_events_actors')}
                </span>
                <Radio
                  aria-labelledby={`${id}-actors`}
                  value={actors}
                  onChange={(value) => setPicked(value as SubscriptionActors)}
                  options={rules.map((value) => ({
                    value,
                    label: localize(actorLabels[value]),
                  }))}
                  wrap
                />
                {undecided && (
                  <p data-testid="event-actors-note" className="text-text-secondary text-xs">
                    {localize('com_ui_events_actors_undecided', {
                      0: localize(actorLabels[actors]),
                    })}
                  </p>
                )}
                {shape.bots && (
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={`${id}-bots`}
                      checked={bots}
                      aria-labelledby={`${id}-bots-label`}
                      onCheckedChange={(checked) => setBots(checked === true)}
                    />
                    <Label id={`${id}-bots-label`} htmlFor={`${id}-bots`} className="text-sm">
                      {localize('com_ui_events_bots')}
                    </Label>
                  </div>
                )}
              </div>
              {shape.filters.length > 0 && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">
                    {localize('com_ui_events_filters')}
                  </legend>
                  {shape.filters.map((key) => {
                    const note: TranslationKeys | undefined = filterNotes[key];
                    return (
                      <div key={key} className="space-y-1">
                        <Label htmlFor={`${id}-${key}`} className="text-xs">
                          {localize(filterLabels[key])}
                        </Label>
                        <Input
                          id={`${id}-${key}`}
                          value={filters[key]}
                          onChange={(event) =>
                            setFilters((current) => ({ ...current, [key]: event.target.value }))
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
                  <p className="text-text-secondary text-xs">
                    {localize('com_ui_events_filters_note')}
                  </p>
                </fieldset>
              )}
              {conditional && (
                <Conditions
                  id={`${id}-conditions`}
                  events={events}
                  draft={conditions}
                  onChange={setConditions}
                  limit={limit}
                />
              )}
            </Section>
            <Section id={id} step="input">
              <div className="space-y-2">
                <Label htmlFor={`${id}-prompt`}>{localize('com_ui_events_prompt')}</Label>
                <Textarea
                  ref={promptRef}
                  id={`${id}-prompt`}
                  value={prompt}
                  rows={4}
                  onChange={(event) => setPrompt(event.target.value)}
                  aria-describedby={`${id}-prompt-note`}
                />
                <p id={`${id}-prompt-note`} className="text-text-secondary text-xs">
                  {localize('com_ui_events_prompt_note')}
                </p>
                {placeholders && (
                  <Placeholders
                    menuId={`${id}-fields`}
                    provider={provider}
                    events={events}
                    prompt={prompt}
                    onInsert={insert}
                  />
                )}
              </div>
            </Section>
            <Section id={id} step="conversation">
              {shape.codeWorkspaces === true && (
                <div className="space-y-2">
                  <h4 className="text-sm font-medium">{localize('com_ui_events_workspaces')}</h4>
                  <p className="text-text-secondary text-xs">
                    {localize('com_ui_events_workspaces_note')}
                  </p>
                  {workspaces != null && (
                    <p className="text-text-secondary text-xs break-words">
                      {workspaces
                        .map(({ workspaceId, additionalWorkspaceIds }) =>
                          [workspaceId, ...(additionalWorkspaceIds ?? [])].join(', '),
                        )
                        .join('; ')}
                    </p>
                  )}
                  {choosing ? (
                    <Workspaces
                      agentId={agentId}
                      selections={workspaces}
                      onApply={(next) => {
                        setWorkspaces(next);
                        setChoosing(false);
                      }}
                      onCancel={() => setChoosing(false)}
                    />
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setChoosing(true)}
                      >
                        {localize('com_ui_code_workspace_choose')}
                      </Button>
                      {workspaces != null && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setWorkspaces(null)}
                        >
                          {localize('com_ui_clear')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {shape.watch && (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={`${id}-watch`}
                    checked={watch}
                    aria-labelledby={`${id}-watch-label`}
                    onCheckedChange={(checked) => setWatch(checked === true)}
                  />
                  <Label id={`${id}-watch-label`} htmlFor={`${id}-watch`} className="text-sm">
                    {localize('com_ui_events_allow_watch')}
                  </Label>
                </div>
              )}
              {groups != null && group != null && (
                <fieldset
                  data-testid="event-group"
                  className="space-y-2"
                  aria-describedby={`${id}-group-note`}
                >
                  <legend className="text-sm font-medium">{localize('com_ui_events_group')}</legend>
                  <span id={`${id}-group-by`} className="text-text-secondary text-xs">
                    {localize('com_ui_events_group_by')}
                  </span>
                  <Radio
                    aria-labelledby={`${id}-group-by`}
                    value={group.by}
                    onChange={(value) => setBy(value as SubscriptionGroupBy)}
                    options={groups.map((value) => ({
                      value,
                      label: localize(groupWords(value, provider).label),
                    }))}
                    wrap
                  />
                  {/* A stored grouping the dialog cannot name is kept, with no words for it. */}
                  {groups.includes(group.by) && (
                    <p id={`${id}-group-note`} className="text-text-secondary text-xs">
                      {localize(groupWords(group.by, provider).note)}
                    </p>
                  )}
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={`${id}-only`}
                      checked={only}
                      aria-labelledby={`${id}-only-label`}
                      onCheckedChange={(checked) => setOnly(checked === true)}
                    />
                    <Label id={`${id}-only-label`} htmlFor={`${id}-only`} className="text-sm">
                      {localize('com_ui_events_group_only')}
                    </Label>
                  </div>
                </fieldset>
              )}
              {shape.window && (
                <div className="space-y-2">
                  <Label htmlFor={`${id}-window`}>{localize('com_ui_events_window')}</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${id}-window`}
                      // Text, not a number field: that one reports text it cannot read as empty,
                      // which here would clear the window, and refuses a step it was not given.
                      type="text"
                      inputMode="decimal"
                      value={wait}
                      className="w-28"
                      onChange={(event) => setWait(event.target.value)}
                      aria-invalid={interval === undefined}
                      aria-describedby={`${id}-window-unit ${id}-window-note`}
                    />
                    <span id={`${id}-window-unit`} className="text-text-secondary text-sm">
                      {localize('com_ui_events_window_unit')}
                    </span>
                  </div>
                  <p id={`${id}-window-note`} className="text-text-secondary text-xs">
                    {localize(
                      groupWindow ? 'com_ui_events_window_group_note' : 'com_ui_events_window_note',
                    )}
                  </p>
                  {canGather && (
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id={`${id}-group-window`}
                        aria-labelledby={`${id}-group-window-label`}
                        checked={groupWindow}
                        disabled={interval == null || interval.ms === 0}
                        onCheckedChange={(checked) => {
                          setAcross(checked === true);
                          if (checked === true) setReply(false);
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
            </Section>
            {shape.reply != null && (
              <Section id={id} step="after">
                <fieldset
                  data-testid="event-after"
                  className="space-y-2"
                  aria-describedby={`${id}-reply-note`}
                >
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={`${id}-reply`}
                      checked={shape.reply && !groupWindow && reply}
                      disabled={!shape.reply || groupWindow}
                      aria-labelledby={`${id}-reply-label`}
                      onCheckedChange={(checked) => setReply(checked === true)}
                    />
                    <Label id={`${id}-reply-label`} htmlFor={`${id}-reply`} className="text-sm">
                      {localize('com_ui_events_reply')}
                    </Label>
                  </div>
                  <p id={`${id}-reply-note`} className="text-text-secondary text-xs">
                    {localize(replyNote(shape.reply, groupWindow))}
                  </p>
                  {shape.reply && provider === 'linear' && (
                    <p className="text-text-secondary text-xs">
                      {localize('com_ui_events_reply_session_note')}
                    </p>
                  )}
                </fieldset>
              </Section>
            )}
            {subscription && (
              <p className="text-text-secondary text-xs">{localize('com_ui_events_edit_note')}</p>
            )}
            {mutation.isError && (
              <Alert variant="error">{eventErrorMessage(mutation.error, localize)}</Alert>
            )}
          </form>
        }
        buttons={
          <Button type="submit" form={`${id}-form`} disabled={!ready || mutation.isLoading}>
            {mutation.isLoading ? <Spinner className="size-4" /> : localize('com_ui_save')}
          </Button>
        }
      />
    </OGDialog>
  );
}
