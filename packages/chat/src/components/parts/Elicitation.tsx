import { useId, useState } from 'react';
import { MessageCircleQuestion, TriangleAlert } from 'lucide-react';
import { Input, Button, Checkbox, useLocalize } from '@librechat/client';
import type { Agents } from 'librechat-data-provider';
import type { FormEvent, ReactNode } from 'react';
import { useMessagePartsHost } from '../../react/host';
import AskOptions from './AskOptions';

type Field = Agents.MCPElicitationField;
type Value = NonNullable<Agents.MCPElicitationResponse['content']>[string];

const INPUT_TYPES: Record<NonNullable<Field['format']>, string> = {
  email: 'email',
  uri: 'url',
  date: 'date',
  'date-time': 'datetime-local',
};

const STEPS: Partial<Record<Field['type'], number | string>> = { integer: 1, number: 'any' };

/** The choices an enum field offers, from whichever of the spec's spellings the server used. */
function choicesOf(field: Field): Array<{ label: string; value: string }> | undefined {
  const titled = field.oneOf ?? field.items?.anyOf;
  if (titled) {
    return titled.map(({ const: value, title }) => ({ value, label: title }));
  }
  return (field.enum ?? field.items?.enum)?.map((value, index) => ({
    value,
    label: field.enumNames?.[index] ?? value,
  }));
}

/** Whether a value is present and long enough; the browser skips length checks on defaults. */
function isFilled(field: Field, value: Value | undefined): boolean {
  if (typeof value === 'string') {
    return value.length >= (field.minLength ?? 0);
  }
  if (Array.isArray(value)) {
    return value.length >= (field.minItems ?? 0);
  }
  return value !== undefined;
}

/** Shows an RFC 3339 instant as the local time a `datetime-local` input holds. */
function toLocalDateTime(value: string): string | undefined {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local
    .toISOString()
    .slice(0, 23)
    .replace(/(:00)?\.000$/, '');
}

/** Converts what the inputs hold into the types the requested schema declares. */
function toContent(
  properties: Record<string, Field>,
  values: Record<string, Value | undefined>,
): Record<string, Value> {
  const content: Record<string, Value> = {};
  for (const [name, field] of Object.entries(properties)) {
    const value = values[name];
    if (value === undefined || !isFilled(field, value)) {
      continue;
    }
    if (field.type === 'number' || field.type === 'integer') {
      content[name] = Number(value);
    } else if (field.format === 'date-time' && typeof value === 'string') {
      content[name] = new Date(value).toISOString();
    } else {
      content[name] = value;
    }
  }
  return content;
}

/** The form an MCP server asked the user to fill in while one of its tools runs. */
export default function Elicitation({
  elicitation,
}: {
  elicitation: Agents.MCPElicitation;
}): ReactNode {
  const localize = useLocalize();
  const baseId = useId();
  const { respondMCPElicitation } = useMessagePartsHost().useToolCallChrome();
  const { properties, required = [] } = elicitation.requestedSchema;
  const [values, setValues] = useState<Record<string, Value | undefined>>(() => {
    const initial: Record<string, Value> = {};
    for (const [name, field] of Object.entries(properties)) {
      const fallback = field.type === 'boolean' ? false : undefined;
      const value =
        field.format === 'date-time' && typeof field.default === 'string'
          ? toLocalDateTime(field.default)
          : (field.default ?? fallback);
      if (value !== undefined) {
        initial[name] = value;
      }
    }
    return initial;
  });
  const [status, setStatus] = useState<'idle' | 'sending' | 'failed'>('idle');

  if (!respondMCPElicitation) {
    return null;
  }

  const locked = status === 'sending';
  const complete = required.every((name) => isFilled(properties[name], values[name]));
  const set = (name: string, value: Value | undefined) =>
    setValues((prev) => ({ ...prev, [name]: value }));
  const send = async (response: Agents.MCPElicitationResponse) => {
    setStatus('sending');
    try {
      // Stays locked until the server retires the form.
      await respondMCPElicitation(elicitation.id, response);
    } catch {
      setStatus('failed');
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (complete && !locked) {
      void send({ action: 'accept', content: toContent(properties, values) });
    }
  };

  const titleId = `${baseId}-title`;
  return (
    <form
      onSubmit={submit}
      aria-labelledby={titleId}
      className="border-border-light bg-surface-primary-alt rounded-theme-surface my-2 flex w-full flex-col gap-3 border p-3"
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="bg-surface-tertiary text-text-secondary flex size-8 shrink-0 items-center justify-center rounded-sm"
        >
          <MessageCircleQuestion className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p id={titleId} className="text-text-secondary text-xs font-medium">
            {localize('com_ui_mcp_elicitation_title', { 0: elicitation.serverName })}
          </p>
          <p className="text-text-primary text-sm wrap-anywhere whitespace-pre-wrap">
            {elicitation.message}
          </p>
        </div>
      </div>
      {Object.entries(properties).map(([name, field]) => {
        const id = `${baseId}-${name}`;
        const label = `${field.title ?? name}${required.includes(name) ? ' *' : ''}`;
        const describedBy = field.description ? `${id}-description` : undefined;
        const description = field.description && (
          <p id={describedBy} className="text-text-secondary text-xs">
            {field.description}
          </p>
        );
        const choices = choicesOf(field);
        const value = values[name];
        if (choices) {
          const multiSelect = field.type === 'array';
          const picked = Array.isArray(value) ? value : [];
          return (
            <div key={name} role="group" aria-labelledby={id} aria-describedby={describedBy}>
              <p id={id} className="text-text-primary mb-1 text-sm font-medium">
                {label}
              </p>
              {description}
              <AskOptions
                className="mt-1 flex flex-col gap-1"
                options={choices}
                multiSelect={multiSelect}
                checked={choices.flatMap((choice, index) =>
                  picked.includes(choice.value) ? [index] : [],
                )}
                selected={
                  multiSelect ? null : choices.findIndex((choice) => choice.value === value)
                }
                selectedIsAnswer
                locked={locked}
                onActivate={(index) => {
                  const choice = choices[index].value;
                  if (!multiSelect) {
                    set(name, choice);
                    return;
                  }
                  set(
                    name,
                    picked.includes(choice)
                      ? picked.filter((item) => item !== choice)
                      : [...picked, choice],
                  );
                }}
              />
            </div>
          );
        }
        if (field.type === 'boolean') {
          return (
            <div key={name} className="flex items-start gap-2">
              <Checkbox
                id={id}
                aria-labelledby={`${id}-label`}
                aria-describedby={describedBy}
                checked={value === true}
                disabled={locked}
                onCheckedChange={(checked) => set(name, checked === true)}
              />
              <div className="min-w-0">
                <label id={`${id}-label`} htmlFor={id} className="text-text-primary text-sm">
                  {label}
                </label>
                {description}
              </div>
            </div>
          );
        }
        const numeric = field.type === 'number' || field.type === 'integer';
        // Fractional bounds would leave no integer the browser accepts; the server checks the real ones.
        const bound = (limit: number | undefined, round: (limit: number) => number) =>
          limit !== undefined && field.type === 'integer' ? round(limit) : limit;
        return (
          <div key={name} className="flex flex-col gap-1">
            <label htmlFor={id} className="text-text-primary text-sm font-medium">
              {label}
            </label>
            {description}
            <Input
              id={id}
              aria-describedby={describedBy}
              type={numeric ? 'number' : (field.format && INPUT_TYPES[field.format]) || 'text'}
              // `any` keeps a default with seconds valid against the browser's 60s step.
              step={field.format === 'date-time' ? 'any' : STEPS[field.type]}
              min={bound(field.minimum, Math.ceil)}
              max={bound(field.maximum, Math.floor)}
              minLength={field.minLength}
              maxLength={field.maxLength}
              aria-required={required.includes(name)}
              disabled={locked}
              value={typeof value === 'string' || typeof value === 'number' ? value : ''}
              onChange={(event) => set(name, event.target.value || undefined)}
            />
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="compact" variant="submit" disabled={!complete || locked}>
          {status === 'sending' ? localize('com_ui_submitting') : localize('com_ui_submit')}
        </Button>
        <Button
          type="button"
          size="compact"
          variant="outline"
          disabled={locked}
          onClick={() => void send({ action: 'decline' })}
        >
          {localize('com_ui_mcp_elicitation_decline')}
        </Button>
        <Button
          type="button"
          size="compact"
          variant="outline"
          disabled={locked}
          onClick={() => void send({ action: 'cancel' })}
        >
          {localize('com_ui_cancel')}
        </Button>
        <span role="status" className="text-text-secondary flex items-center text-xs">
          {status === 'failed' && (
            <span className="text-text-warning flex items-center">
              <TriangleAlert className="me-1.5 h-4 w-4" aria-hidden="true" />
              {localize('com_ui_mcp_elicitation_failed')}
            </span>
          )}
        </span>
      </div>
    </form>
  );
}
