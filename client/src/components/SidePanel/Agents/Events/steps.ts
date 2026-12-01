import { placeholders } from 'librechat-data-provider';
import type { ConnectionChoice, RunGrantView, Subscription } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { grantLabels, groupWords } from './labels';

/**
 * The steps of a subscription's pipeline, in the order an event goes through them: where it
 * comes from, what lets it through, what the agent is asked, which chat it lands in, and what
 * the run may use. The card shows one chip per step and the dialog one section per step.
 */
export type Step = 'source' | 'conditions' | 'input' | 'conversation' | 'tools' | 'after';

export const STEPS: readonly Step[] = [
  'source',
  'conditions',
  'input',
  'conversation',
  'tools',
  'after',
];

export const stepTitles: Record<Step, TranslationKeys> = {
  source: 'com_ui_events_step_source',
  conditions: 'com_ui_events_step_conditions',
  input: 'com_ui_events_step_input',
  conversation: 'com_ui_events_step_conversation',
  tools: 'com_ui_events_step_tools',
  after: 'com_ui_events_after',
};

/**
 * One chip: the words it shows, and whether the step needs the owner's attention. The words
 * are a key, or text a host already formatted (a schedule's cadence, a project's name).
 */
export type StepSummary = {
  step: Step;
  values?: Record<string, string | number>;
  warning?: boolean;
} & ({ key: TranslationKeys; text?: undefined } | { text: string; key?: undefined });

/**
 * What each step of a subscription says on its card. Pure, so the card and the Events page
 * agree, and it reads nothing a card does not already hold.
 */
export function summarize(
  subscription: Subscription,
  connection: ConnectionChoice | undefined,
  grant: RunGrantView['state'] | undefined,
  undecided: boolean,
): StepSummary[] {
  const rules = subscription.when?.rules.length ?? 0;
  const fields = placeholders(subscription.prompt).length;
  const grouping = groupWords(subscription.group?.by ?? 'event', connection?.provider ?? 'github');
  const grantLabel = grant != null ? grantLabels[grant] : undefined;
  const replies = subscription.after?.some((action) => action.kind === 'reply') === true;
  const chips: StepSummary[] = [
    {
      step: 'source',
      key: 'com_ui_events_step_events',
      values: { count: subscription.events.length },
      warning: connection == null,
    },
    rules > 0
      ? {
          step: 'conditions',
          key:
            subscription.when?.match === 'any'
              ? 'com_ui_events_conditions_any'
              : 'com_ui_events_conditions_all',
          values: { count: rules },
          warning: undecided,
        }
      : { step: 'conditions', key: 'com_ui_events_step_conditions_none', warning: undecided },
    fields > 0
      ? { step: 'input', key: 'com_ui_events_step_fields', values: { count: fields } }
      : { step: 'input', key: 'com_ui_events_step_input_plain' },
    {
      step: 'conversation',
      key: subscription.group?.only === true ? 'com_ui_events_step_followed' : grouping.summary,
    },
    grantLabel != null
      ? { step: 'tools', key: grantLabel, warning: true }
      : {
          step: 'tools',
          key:
            grant === 'active'
              ? 'com_ui_events_step_tools_allowed'
              : 'com_ui_events_step_tools_agent',
        },
  ];
  // After the run is drawn only when something follows it: a card that posts nothing back is
  // the pipeline it was before replies existed.
  return replies ? [...chips, { step: 'after', key: 'com_ui_events_reply_summary' }] : chips;
}
