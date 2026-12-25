import { useState } from 'react';
import { X, Plus } from 'lucide-react';
import { Tag, Input, Radio, Button, Dropdown, IconButton } from '@librechat/client';
import {
  ruleFits,
  arityOf,
  testable,
  fieldNamed,
  CONDITION_OPS,
  isEventFieldName,
  SUBSCRIPTION_RULES_MAX,
  SUBSCRIPTION_RULES_DEFAULT,
} from 'librechat-data-provider';
import type {
  SubscriptionRule,
  SubscriptionWhen,
  EventFieldType,
  ConditionOp,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { fieldLabel, opLabels, valueLabels } from './labels';
import { useLocalize } from '~/hooks';

/** One condition as the editor holds it: the text of its value field kept apart from the value. */
export interface DraftRule {
  field: string;
  op: ConditionOp;
  /** The value of a list, an enum or a yes/no; a typed value is read from `text`. */
  value?: SubscriptionRule['value'];
  text: string;
}

export interface Draft {
  match: 'all' | 'any';
  rules: DraftRule[];
  /**
   * Stored rules this editor cannot show, as on a field a newer server knows. They are saved
   * back as they were, after the rules it shows.
   */
  kept: unknown[];
}

/** A stored value as its field shows it. */
const shown = (value: SubscriptionRule['value']) =>
  value == null || Array.isArray(value) || typeof value === 'boolean' ? '' : String(value);

/** The editor's draft of a subscription's stored conditions. */
export function draftFrom(when?: SubscriptionWhen | null): Draft {
  const rules: DraftRule[] = [];
  const kept: unknown[] = [];
  for (const rule of when?.rules ?? []) {
    if (isEventFieldName(rule.field) && ruleFits(rule)) {
      rules.push({ field: rule.field, op: rule.op, value: rule.value, text: shown(rule.value) });
    } else {
      kept.push(rule);
    }
  }
  return { match: when?.match ?? 'all', rules, kept };
}

/** A field's type by name; a name the catalog does not know reads as text. */
const typeOf = (name: string): EventFieldType => fieldNamed(name)?.type ?? 'string';

/** A new rule on a field, with its first comparison and no value yet. */
function fresh(field: string): DraftRule {
  const type = typeOf(field);
  return {
    field,
    op: CONDITION_OPS[type][0],
    ...(type === 'boolean' && { value: true }),
    text: '',
  };
}

/** The rule a draft stands for, or `undefined` while its value is not one the rule takes. */
export function ruleFrom(draft: DraftRule): SubscriptionRule | undefined {
  const arity = arityOf(draft.op);
  const kind = typeOf(draft.field);
  let value: SubscriptionRule['value'];
  if (arity === 'many') {
    value = Array.isArray(draft.value) && draft.value.length > 0 ? draft.value : undefined;
  } else if (arity === 'one') {
    if (kind === 'boolean' || kind === 'enum') value = draft.value;
    else if (kind === 'number' || draft.op === 'gt' || draft.op === 'lt') {
      const text = draft.text.trim();
      value = text !== '' && Number.isFinite(Number(text)) ? Number(text) : undefined;
    } else value = draft.text.trim() || undefined;
    if (value === undefined) return undefined;
  }
  const rule: SubscriptionRule = {
    field: draft.field,
    op: draft.op,
    ...(value !== undefined && { value }),
  };
  return ruleFits(rule) ? rule : undefined;
}

/**
 * The conditions a draft stands for: `null` for none, which clears them, and `undefined` while
 * a rule is incomplete or is on a field none of the events carries, which holds the save.
 */
export function whenFrom(
  draft: Draft,
  events: readonly string[],
): SubscriptionWhen | null | undefined {
  if (draft.rules.length === 0 && draft.kept.length === 0) return null;
  const carried = new Set(testable(events).map((entry) => entry.name));
  const rules: SubscriptionRule[] = [];
  for (const each of draft.rules) {
    const rule = ruleFrom(each);
    if (rule == null || !carried.has(rule.field)) return undefined;
    rules.push(rule);
  }
  return { match: draft.match, rules: [...rules, ...(draft.kept as SubscriptionRule[])] };
}

/** How a value a provider sends but the labels do not list reads: `new_state` as `new state`. */
const spoken = (value: string) => value.replace(/_/g, ' ');

function ListValue({
  id,
  label,
  values,
  onChange,
}: {
  id: string;
  label: string;
  values: string[];
  onChange: (values: string[]) => void;
}) {
  const localize = useLocalize();
  const [text, setText] = useState('');
  const add = () => {
    const value = text.trim();
    if (value !== '' && !values.includes(value)) onChange([...values, value]);
    setText('');
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <Input
        id={id}
        value={text}
        aria-label={label}
        aria-describedby={`${id}-note`}
        onChange={(event) => setText(event.target.value)}
        onBlur={add}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ',') {
            event.preventDefault();
            add();
          }
        }}
      />
      <p id={`${id}-note`} className="text-text-secondary text-xs">
        {localize('com_ui_events_condition_values_note')}
      </p>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-1" aria-label={label}>
          {values.map((value) => (
            <li key={value}>
              <Tag
                label={value}
                variant="neutral"
                CancelButton={
                  <IconButton
                    label={localize('com_ui_events_condition_value_remove', { 0: value })}
                    size="xs"
                    variant="ghost"
                    className="me-0.5"
                    onClick={() => onChange(values.filter((entry) => entry !== value))}
                  >
                    <X className="size-3" aria-hidden="true" />
                  </IconButton>
                }
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RuleRow({
  id,
  index,
  rule,
  offered,
  carried,
  portal,
  onChange,
  onRemove,
}: {
  id: string;
  index: number;
  rule: DraftRule;
  offered: string[];
  carried: boolean;
  portal: boolean;
  onChange: (rule: DraftRule) => void;
  onRemove: () => void;
}) {
  const localize = useLocalize();
  const type = typeOf(rule.field);
  const values = fieldNamed(rule.field)?.values ?? [];
  const arity = arityOf(rule.op);
  const fields = offered.includes(rule.field) ? offered : [rule.field, ...offered];
  const position = index + 1;
  const valueLabel = `${localize('com_ui_events_condition_value')} ${position}`;
  const numeric = type === 'number' || rule.op === 'gt' || rule.op === 'lt';
  const invalid = arity === 'one' && rule.text !== '' && numeric && ruleFrom(rule) == null;

  let control: ReactNode = null;
  if (arity === 'many') {
    control = (
      <ListValue
        id={`${id}-value`}
        label={valueLabel}
        values={Array.isArray(rule.value) ? rule.value : []}
        onChange={(values) => onChange({ ...rule, value: values })}
      />
    );
  } else if (arity === 'one' && type === 'boolean') {
    control = (
      <Dropdown
        value={rule.value === false ? 'false' : 'true'}
        onChange={(value) => onChange({ ...rule, value: value === 'true' })}
        options={[
          { value: 'true', label: localize('com_ui_yes') },
          { value: 'false', label: localize('com_ui_no') },
        ]}
        ariaLabel={valueLabel}
        variant="field"
        portal={portal}
      />
    );
  } else if (arity === 'one' && type === 'enum') {
    control = (
      <Dropdown
        value={typeof rule.value === 'string' ? rule.value : ''}
        onChange={(value) => onChange({ ...rule, value })}
        options={values.map((value) => {
          const label = valueLabels[value];
          return { value, label: label ? localize(label) : spoken(value) };
        })}
        ariaLabel={valueLabel}
        placeholder={localize('com_ui_events_condition_value_pick')}
        variant="field"
        portal={portal}
      />
    );
  } else if (arity === 'one') {
    control = (
      <Input
        id={`${id}-value`}
        type="text"
        inputMode={numeric ? 'decimal' : undefined}
        value={rule.text}
        aria-label={valueLabel}
        aria-invalid={invalid}
        aria-describedby={rule.op === 'like' ? `${id}-like` : undefined}
        onChange={(event) => onChange({ ...rule, text: event.target.value })}
      />
    );
  }

  return (
    <li
      data-testid="event-condition"
      className="border-border-light space-y-1 rounded-lg border p-2"
    >
      <div className="flex flex-wrap items-start gap-2">
        <Dropdown
          value={rule.field}
          onChange={(value) => isEventFieldName(value) && onChange(fresh(value))}
          options={fields.map((name) => ({ value: name, label: localize(fieldLabel(name)) }))}
          ariaLabel={`${localize('com_ui_events_condition_field')} ${position}`}
          aria-invalid={!carried}
          aria-describedby={carried ? undefined : `${id}-uncarried`}
          variant="field"
          portal={portal}
        />
        <Dropdown
          value={rule.op}
          onChange={(value) => {
            const op = value as ConditionOp;
            // A value that suits the old comparison need not suit the new one.
            const kept = arityOf(op) === arity ? rule.value : undefined;
            onChange({ ...rule, op, value: type === 'boolean' ? true : kept });
          }}
          options={CONDITION_OPS[type].map((op) => ({
            value: op,
            label: localize(opLabels[op]),
          }))}
          ariaLabel={`${localize('com_ui_events_condition_op')} ${position}`}
          variant="field"
          portal={portal}
        />
        <div className="flex min-w-0 flex-1 items-start gap-2">
          {control}
          <IconButton
            label={localize('com_ui_events_condition_remove', { 0: position })}
            size="sm"
            onClick={onRemove}
          >
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      {rule.op === 'like' && (
        <p id={`${id}-like`} className="text-text-secondary text-xs">
          {localize('com_ui_events_condition_like_note')}
        </p>
      )}
      {!carried && (
        <p id={`${id}-uncarried`} role="alert" className="text-text-destructive text-xs">
          {localize('com_ui_events_condition_uncarried')}
        </p>
      )}
    </li>
  );
}

/**
 * The conditions an event has to meet to start a run: which fields of the chosen events to
 * test, how, and whether all or any of them must hold. Rules it cannot show are kept.
 */
export default function Conditions({
  id,
  events,
  draft,
  onChange,
  limit = SUBSCRIPTION_RULES_DEFAULT,
  portal = false,
}: {
  id: string;
  events: readonly string[];
  draft: Draft;
  onChange: (draft: Draft) => void;
  /** The most conditions the deployment lets one subscription hold. */
  limit?: number;
  portal?: boolean;
}) {
  const localize = useLocalize();
  const offered = testable(events).map((entry) => entry.name);
  const most = Math.min(limit, SUBSCRIPTION_RULES_MAX);
  const count = draft.rules.length + draft.kept.length;
  const full = count >= most;
  const set = (rules: DraftRule[]) => onChange({ ...draft, rules });

  return (
    <fieldset className="space-y-2" aria-describedby={`${id}-note`}>
      <legend className="sr-only">{localize('com_ui_events_conditions')}</legend>
      <p id={`${id}-note`} className="text-text-secondary text-xs">
        {localize('com_ui_events_conditions_note')}
      </p>
      {count > 1 && (
        <div className="space-y-2">
          <span id={`${id}-match`} className="text-text-primary block text-xs font-medium">
            {localize('com_ui_events_conditions_match')}
          </span>
          <Radio
            aria-labelledby={`${id}-match`}
            value={draft.match}
            onChange={(value) => onChange({ ...draft, match: value === 'any' ? 'any' : 'all' })}
            options={[
              { value: 'all', label: localize('com_ui_events_conditions_match_all') },
              { value: 'any', label: localize('com_ui_events_conditions_match_any') },
            ]}
            wrap
          />
        </div>
      )}
      {draft.rules.length > 0 && (
        <ul className="space-y-2">
          {draft.rules.map((rule, index) => (
            <RuleRow
              // Rules have no identity of their own; a row is its place in the list.
              key={index}
              id={`${id}-rule-${index}`}
              index={index}
              rule={rule}
              offered={offered}
              carried={offered.includes(rule.field)}
              portal={portal}
              onChange={(next) => set(draft.rules.map((each, at) => (at === index ? next : each)))}
              onRemove={() => set(draft.rules.filter((_, at) => at !== index))}
            />
          ))}
        </ul>
      )}
      {draft.kept.length > 0 && (
        <p data-testid="event-conditions-kept" className="text-text-secondary text-xs">
          {localize('com_ui_events_conditions_kept', { count: draft.kept.length })}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={full || offered.length === 0}
          onClick={() => set([...draft.rules, fresh(offered[0])])}
        >
          <Plus className="me-1 size-4" aria-hidden="true" />
          {localize('com_ui_events_condition_add')}
        </Button>
        {full && (
          <span className="text-text-secondary text-xs">
            {localize('com_ui_events_conditions_limit', { 0: most })}
          </span>
        )}
      </div>
    </fieldset>
  );
}
