import { useId, useMemo, useState } from 'react';
import {
  SUBSCRIPTION_WINDOW_MAX_MS,
  subscriptionActors,
  AGENT_EVENT_TYPES,
} from 'librechat-data-provider';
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
import type {
  SubscriptionFilters,
  SubscriptionActors,
  SubscriptionWindow,
  ConnectionChoice,
  AgentEventType,
  Subscription,
} from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import { useEventSubscriptionMutations } from '~/data-provider/Events';
import { actorLabels, eventErrorLabel, eventLabels } from './labels';
import { useLocalize } from '~/hooks';

/** A repository host's filter fields; a webhook source's `types` is not edited here yet. */
type FilterKey = Exclude<keyof SubscriptionFilters, 'types'>;
const filterKeys: FilterKey[] = ['repositories', 'branches', 'labels'];
const filterLabels = {
  repositories: 'com_ui_events_filter_repositories',
  branches: 'com_ui_events_filter_branches',
  labels: 'com_ui_events_filter_labels',
} as const;

/** A comma-separated field as the list it stands for. */
const list = (text: string): string[] =>
  text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

/** A stored list as its field shows it. */
const shown = (values?: string[]) => values?.join(', ') ?? '';

/**
 * The filters the fields stand for. A field the owner left as it was keeps the stored list
 * unchanged, so a value that holds a comma is not split by a save that never touched it.
 */
export function filtersFrom(
  text: Record<FilterKey, string>,
  stored?: SubscriptionFilters,
): SubscriptionFilters | null {
  const filters: SubscriptionFilters = {};
  for (const key of filterKeys) {
    const kept = stored?.[key];
    const values = kept && text[key] === shown(kept) ? kept : list(text[key]);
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

/** The rule a new subscription starts on: write access, or the first the deployment decides. */
function firstRule(decided: readonly SubscriptionActors[] | undefined): SubscriptionActors {
  return decided == null || decided.includes('write') ? 'write' : (decided[0] ?? 'write');
}

type Fields = Pick<Subscription, 'events' | 'prompt' | 'actors' | 'bots' | 'watch'> & {
  filters: SubscriptionFilters | null;
  window: SubscriptionWindow | null;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The fields an edit changes, or `null` when it changes none. */
export function changes(current: Subscription, next: Fields): Partial<Fields> | null {
  const patch: Partial<Fields> = {};
  if (!same([...current.events].sort(), [...next.events].sort())) patch.events = next.events;
  if (current.prompt !== next.prompt) patch.prompt = next.prompt;
  if (current.actors !== next.actors) patch.actors = next.actors;
  if (current.bots !== next.bots) patch.bots = next.bots;
  if (current.watch !== next.watch) patch.watch = next.watch;
  if (!same(current.filters, next.filters)) patch.filters = next.filters;
  if (!same(current.window, next.window)) patch.window = next.window;
  return Object.keys(patch).length ? patch : null;
}

/** Creates a subscription on the agent, or edits one: what it listens for and what it asks. */
export default function EventDialog({
  agentId,
  subscription,
  connections,
  decided,
  onOpenChange,
  triggerRef,
}: {
  agentId: string;
  /** Absent, a new one is made. */
  subscription?: Subscription;
  connections: ConnectionChoice[];
  /** The actor rules this deployment can hold an event to; every rule where it does not say. */
  decided?: readonly SubscriptionActors[];
  onOpenChange: (open: boolean) => void;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
}) {
  const localize = useLocalize();
  const id = useId();
  const { create, update } = useEventSubscriptionMutations(agentId);
  const mutation = subscription ? update : create;
  const [connection, setConnection] = useState(
    subscription?.connection ?? (connections.length === 1 ? connections[0].id : ''),
  );
  const [events, setEvents] = useState<string[]>(subscription?.events ?? []);
  const [prompt, setPrompt] = useState(subscription?.prompt ?? '');
  const [actors, setActors] = useState<SubscriptionActors>(
    () => subscription?.actors ?? firstRule(decided),
  );
  // A rule the deployment cannot decide starts no run, so it is not offered as a choice. One a
  // subscription already stores stays, selected, with a note: the owner sees what is stored
  // and can move off it, and saving another field does not change it behind their back.
  const rules = offeredRules(decided, subscription?.actors);
  const undecided = decided != null && !decided.includes(actors);
  const [bots, setBots] = useState(subscription?.bots ?? false);
  const [watch, setWatch] = useState(subscription?.watch ?? false);
  const [wait, setWait] = useState(() => seconds(subscription?.window));
  const [filters, setFilters] = useState<Record<FilterKey, string>>(() => ({
    repositories: shown(subscription?.filters?.repositories),
    branches: shown(subscription?.filters?.branches),
    labels: shown(subscription?.filters?.labels),
  }));

  const provider = connections.find((choice) => choice.id === connection)?.provider ?? 'github';
  const offered = useMemo(
    () => AGENT_EVENT_TYPES.filter((type) => type.startsWith(`${provider}.`)),
    [provider],
  );
  const items = useMemo(
    () => connections.map((choice) => ({ label: choice.account, value: choice.id })),
    [connections],
  );
  const span = windowFrom(wait, subscription?.window);
  const ready =
    connection !== '' && events.length > 0 && prompt.trim() !== '' && span !== undefined;

  const save = () => {
    if (!ready || span === undefined || mutation.isLoading) return;
    const fields = {
      events,
      prompt: prompt.trim(),
      actors,
      bots,
      watch,
    };
    const onSuccess = () => onOpenChange(false);
    if (subscription) {
      // Only what changed is sent: any edit but turning it off or on leaves the grant behind.
      const patch = changes(subscription, {
        ...fields,
        filters: filtersFrom(filters, subscription.filters),
        window: span,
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
    const chosen = filtersFrom(filters);
    create.mutate(
      {
        ...fields,
        connection,
        agentId,
        ...(chosen && { filters: chosen }),
        ...(span && { window: span }),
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
            <div className="space-y-2">
              <Label htmlFor={`${id}-connection`}>{localize('com_ui_events_connection')}</Label>
              {subscription ? (
                <p id={`${id}-connection`} className="text-text-primary text-sm">
                  {items.find((item) => item.value === connection)?.label ??
                    localize('com_ui_events_connection_gone')}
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
            <div className="space-y-2">
              <Label htmlFor={`${id}-prompt`}>{localize('com_ui_events_prompt')}</Label>
              <Textarea
                id={`${id}-prompt`}
                value={prompt}
                rows={4}
                onChange={(event) => setPrompt(event.target.value)}
                aria-describedby={`${id}-prompt-note`}
              />
              <p id={`${id}-prompt-note`} className="text-text-secondary text-xs">
                {localize('com_ui_events_prompt_note')}
              </p>
            </div>
            <div className="space-y-2">
              <span id={`${id}-actors`} className="text-sm font-medium">
                {localize('com_ui_events_actors')}
              </span>
              <Radio
                aria-labelledby={`${id}-actors`}
                value={actors}
                onChange={(value) => setActors(value as SubscriptionActors)}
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
            </div>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">{localize('com_ui_events_filters')}</legend>
              {filterKeys.map((key) => (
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
                  />
                </div>
              ))}
              <p className="text-text-secondary text-xs">
                {localize('com_ui_events_filters_note')}
              </p>
            </fieldset>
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
                  aria-invalid={span === undefined}
                  aria-describedby={`${id}-window-unit ${id}-window-note`}
                />
                <span id={`${id}-window-unit`} className="text-text-secondary text-sm">
                  {localize('com_ui_events_window_unit')}
                </span>
              </div>
              <p id={`${id}-window-note`} className="text-text-secondary text-xs">
                {localize('com_ui_events_window_note')}
              </p>
            </div>
            {subscription && (
              <p className="text-text-secondary text-xs">{localize('com_ui_events_edit_note')}</p>
            )}
            {mutation.isError && (
              <Alert variant="error">{localize(eventErrorLabel(mutation.error))}</Alert>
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
