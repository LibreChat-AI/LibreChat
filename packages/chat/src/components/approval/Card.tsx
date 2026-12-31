import { useMemo, useState } from 'react';
import { Button } from '@librechat/client';
import { X, Check, Pencil, ChevronRight, MessageSquare } from 'lucide-react';
import type { ReactNode, ReactElement, ComponentType } from 'react';
import type { Agents } from 'librechat-data-provider';
import type { Repetition, ScheduleRequest } from '../../core/parts/schedule';
import type { SubscribeRequest } from '../../core/parts/subscribe';
import type { ApprovalPreview } from '../../core/parts/approval';
import { approvalDescriptionKey } from '../../core/parts/approval';
import ToolIcon, { getToolIconType } from '../parts/ToolIcon';
import { readRepetition } from '../../core/parts/schedule';
import { EVENT_LABELS } from '../messages/EventOrigin';
import { parseUnifiedDiff } from '../parts/DiffView';
import { useApprovalContext } from './context';
import { classes } from '../parts/classes';
import DiffBand from '../parts/DiffBand';

/** Copy for the approval surfaces. A method, so a host localize typed with its own key union
 *  still fits. The keys passed here come from these components. */
export type ApprovalReviewCopy = {
  translate(key: string, values?: Record<string, string | number>): string;
}['translate'];

type DecisionType = Agents.ToolApprovalDecisionType;

/** More of a folded prompt than one line can show. */
const LINE = 200;

const KIND_LABELS: Record<ApprovalPreview['kind'], string> = {
  command: 'com_ui_proposed_command',
  create: 'com_ui_proposed_contents',
  edit: 'com_ui_proposed_replacements',
  schedule: 'com_ui_prompt',
  subscribe: 'com_ui_approval_subscribe_instructions',
  generic: 'com_ui_proposed_arguments',
};

/** What a paused call is called, on every surface that names one. */
export function previewTitle(preview: ApprovalPreview, localize: ApprovalReviewCopy): string {
  if (preview.kind === 'command') return localize('com_ui_review_run_command');
  if (preview.skill != null) return localize('com_ui_review_improve_skill', { 0: preview.skill });
  if (preview.kind === 'create') {
    return preview.target
      ? localize('com_ui_review_create_file', { 0: preview.target })
      : localize('com_ui_review_create_file_generic');
  }
  if (preview.kind === 'edit') {
    return preview.target
      ? localize('com_ui_review_edit_file', { 0: preview.target })
      : localize('com_ui_review_edit_file_generic');
  }
  if (preview.kind === 'schedule') {
    return localize('com_ui_review_create_schedule', { 0: preview.target ?? '' });
  }
  if (preview.kind === 'subscribe') {
    return localize('com_ui_review_subscribe', { 0: preview.target ?? '' });
  }
  return preview.toolName;
}

/** Two hours reads better than 120 minutes, but 90 minutes is said exactly. */
function relativeTime(minutes: number): string {
  const format = new Intl.RelativeTimeFormat(undefined);
  if (minutes >= 1440 && minutes % 1440 === 0) return format.format(minutes / 1440, 'day');
  return minutes >= 60 && minutes % 60 === 0
    ? format.format(minutes / 60, 'hour')
    : format.format(minutes, 'minute');
}

/** The shortest time between two runs, in the largest unit that says it well. */
function duration(minutes: number): string {
  const format = (value: number, unit: 'day' | 'hour' | 'minute') =>
    new Intl.NumberFormat(undefined, { style: 'unit', unit, unitDisplay: 'long' }).format(value);
  if (minutes >= 1440) return format(Math.round(minutes / 1440), 'day');
  return minutes % 60 === 0 ? format(minutes / 60, 'hour') : format(minutes, 'minute');
}

/** Any time in this week will do, since only its clock and its weekday are written out. */
const clock = (hour: number, minute: number): string =>
  new Date(2026, 0, 4, hour, minute).toLocaleTimeString(undefined, { timeStyle: 'short' });
const weekday = (day: number): string =>
  new Date(2026, 0, 4 + day).toLocaleDateString(undefined, { weekday: 'long' });

function repeats({ cadence, gap }: Repetition, localize: ApprovalReviewCopy): string {
  if (cadence.frequency === 'cron') {
    return localize('com_ui_approval_schedule_cron', {
      cron: cadence.expression,
      gap: duration(gap),
    });
  }
  const { frequency, hour, minute, daysOfWeek = [] } = cadence;
  if (frequency === 'hourly') {
    return localize('com_ui_schedule_runs_hourly', { minute: String(minute).padStart(2, '0') });
  }
  return localize(`com_ui_schedule_runs_${frequency}`, {
    time: clock(hour, minute),
    days: daysOfWeek.map(weekday).join(', '),
  });
}

function schedulePlace({ here, cron }: ScheduleRequest): string {
  if (here) return 'com_ui_approval_schedule_here';
  return cron == null ? 'com_ui_approval_schedule_new_chat' : 'com_ui_approval_schedule_new_chats';
}

function scheduleTime(schedule: ScheduleRequest, localize: ApprovalReviewCopy): string {
  const { minutes, at, cron = '', timezone } = schedule;
  if (minutes != null) {
    return localize('com_ui_approval_schedule_in', { time: relativeTime(minutes) });
  }
  const zone = timezone ?? localize('com_ui_approval_schedule_your_zone');
  if (at != null) {
    return localize('com_ui_approval_schedule_at', { time: at.replace('T', ' '), zone });
  }
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const repetition = readRepetition(schedule, local);
  if (repetition == null) return localize('com_ui_schedule_runs_cron', { expression: cron });
  const runs = repetition.runs.map((run) =>
    run.toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: timezone ?? local,
    }),
  );
  return localize('com_ui_approval_schedule_repeats', {
    how: repeats(repetition, localize),
    runs: runs.join(' · '),
    zone,
  });
}

/** What a call says beside its title, each as a term and what it is. */
function Terms({
  rows,
  agent,
  testId,
  localize,
  isCompact = false,
  bare = false,
}: {
  rows: ReadonlyArray<readonly [label: string, value: string]>;
  agent?: string;
  /** Short ones share a line, for a card whose question has to stay in view. */
  isCompact?: boolean;
  bare?: boolean;
  testId: string;
  localize: ApprovalReviewCopy;
}): ReactElement {
  return (
    <dl
      data-testid={testId}
      className={classes(
        'text-sm',
        !bare && 'px-3',
        isCompact
          ? 'flex flex-wrap gap-x-5 gap-y-0.5'
          : 'grid grid-cols-[auto_1fr] gap-x-3 gap-y-1',
        !bare && (isCompact ? 'pb-2' : 'pb-3'),
      )}
    >
      {agent != null && (
        <>
          <dt className="text-text-secondary">{localize('com_ui_agent')}</dt>
          <dd className="text-text-primary wrap-anywhere">
            <bdi>{agent}</bdi>
          </dd>
        </>
      )}
      {rows.map(([label, value]) => (
        <div key={label} className={isCompact ? 'flex gap-x-2' : 'contents'}>
          <dt className="text-text-secondary shrink-0">{localize(label)}</dt>
          <dd className="text-text-primary wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What the person decides on besides the prompt: what runs, when, and where the answer goes. */
function ScheduleTerms({
  schedule,
  agent,
  days,
  asksTools,
  bare,
  localize,
}: {
  schedule: ScheduleRequest;
  days?: number;
  agent?: string;
  /** The question below names the agent. */
  asksTools: boolean;
  bare: boolean;
  localize: ApprovalReviewCopy;
}): ReactElement {
  const { maxRuns } = schedule;
  const from = schedule.from?.replace('T', ' ');
  const end =
    schedule.until?.replace('T', ' ') ??
    (days == null ? undefined : localize('com_ui_approval_schedule_days', { count: days }));
  return (
    <Terms
      testId="approval-schedule"
      bare={bare}
      isCompact={asksTools}
      agent={asksTools ? undefined : agent}
      localize={localize}
      rows={[
        ['com_ui_approval_schedule_when', scheduleTime(schedule, localize)],
        ...(from == null ? [] : [['com_ui_approval_schedule_from', from] as const]),
        ...(end == null ? [] : [['com_ui_approval_schedule_until', end] as const]),
        ...(maxRuns == null
          ? []
          : [['com_ui_approval_schedule_runs', maxRuns.toLocaleString()] as const]),
        ['com_ui_approval_schedule_where', localize(schedulePlace(schedule))],
      ]}
    />
  );
}

/** What reaches the chat and for how long, and what the agent may do there without being asked. */
function SubscribeTerms({
  subscribe: { events, days, actors, bots, botsAdded, checks, conditions },
  agent,
  asksTools,
  bare,
  localize,
}: {
  subscribe: SubscribeRequest;
  agent?: string;
  /** The question below names the agent and what it may do, and the title says where. */
  asksTools: boolean;
  bare: boolean;
  localize: ApprovalReviewCopy;
}): ReactElement {
  let from: string | undefined;
  if (actors === 'write') {
    from = bots ? 'com_ui_approval_subscribe_write' : 'com_ui_approval_subscribe_people_write';
  } else if (actors === 'linked') {
    from = bots ? 'com_ui_approval_subscribe_linked' : 'com_ui_approval_subscribe_people_linked';
  } else if (
    actors === 'any' &&
    !(checks && events?.every((type) => type === 'github.check_suite.completed'))
  ) {
    from = bots ? 'com_ui_approval_subscribe_anyone' : 'com_ui_approval_subscribe_people';
  }
  const senders = [
    ...(from ? [localize(from)] : []),
    ...(botsAdded ? [localize('com_ui_approval_subscribe_bots_added')] : []),
  ].join(' · ');
  const types = events?.map((type) =>
    Object.prototype.hasOwnProperty.call(EVENT_LABELS, type) ? localize(EVENT_LABELS[type]) : type,
  );
  return (
    <Terms
      testId="approval-subscribe"
      bare={bare}
      isCompact={asksTools}
      agent={asksTools ? undefined : agent}
      localize={localize}
      rows={[
        [
          'com_ui_approval_subscribe_events',
          [
            types == null ? localize('com_ui_approval_subscribe_events_all') : types.join(' · '),
            ...(conditions ? [localize('com_ui_approval_subscribe_conditions')] : []),
            ...(checks ? [localize('com_ui_approval_subscribe_checks')] : []),
          ].join(' · '),
        ],
        ...(senders ? [['com_ui_approval_subscribe_from', senders] as const] : []),
        [
          'com_ui_approval_subscribe_until',
          days == null
            ? localize('com_ui_approval_subscribe_longest')
            : localize('com_ui_approval_subscribe_days', { count: days }),
        ],
        ...(asksTools
          ? []
          : ([
              ['com_ui_approval_schedule_where', localize('com_ui_approval_schedule_here')],
              ['com_ui_approval_subscribe_may', localize('com_ui_approval_subscribe_no_tools')],
            ] as const)),
      ]}
    />
  );
}

/** What a recorded decision puts in the card's mark, in place of the tool's own icon. */
const DECISION_MARK: Record<DecisionType, ComponentType<{ className?: string }>> = {
  approve: Check,
  reject: X,
  edit: Pencil,
  respond: MessageSquare,
};

/** Approving and rejecting take the status tones; a decision that hands the call back changed,
 *  or answers in its place, keeps the neutral fill. */
const DECISION_MARK_TONE: Record<DecisionType, string> = {
  approve: 'bg-status-success-subtle text-status-success',
  reject: 'bg-status-error-subtle text-status-error',
  edit: 'bg-surface-tertiary text-text-primary',
  respond: 'bg-surface-tertiary text-text-primary',
};

/**
 * The tile that leads a card: the tool's icon while the call waits, and the decision once one is
 * recorded, so a long batch shows at a glance which calls are still open. Decorative, since the
 * pressed control under the preview already says the decision in words.
 */
export function ActionMark({
  toolName,
  skill = false,
  decision,
}: {
  toolName: string;
  /** A write to a skill's files, marked with the skill icon rather than the file tool's. */
  skill?: boolean;
  decision: DecisionType | undefined;
}): ReactElement {
  const Decided = decision == null ? null : DECISION_MARK[decision];
  return (
    <span
      aria-hidden="true"
      className={classes(
        'duration-theme-fast flex size-8 shrink-0 items-center justify-center rounded-sm transition-colors motion-reduce:transition-none',
        decision == null ? 'bg-surface-tertiary' : DECISION_MARK_TONE[decision],
      )}
    >
      {Decided == null ? (
        <ToolIcon type={skill ? 'skill' : getToolIconType(toolName)} />
      ) : (
        <Decided
          key={decision}
          className="animate-in fade-in-0 zoom-in-75 size-4 duration-150 ease-out motion-reduce:animate-none"
        />
      )}
    </span>
  );
}

/** What a call will do: its terms, its changes, or its command or arguments. */
export function ApprovalBody({
  preview,
  localize,
  bare = false,
  asksTools = false,
}: {
  preview: ApprovalPreview;
  localize: ApprovalReviewCopy;
  /** The controls ask what the agent may do, so this keeps to what they do not say. */
  asksTools?: boolean;
  /** The frame around it says what this is and scrolls it, so it has no lines or room of its own,
   *  and a caption only where other text stands above. */
  bare?: boolean;
}): ReactElement {
  /** Folded to one line beside the question, which has to stay in view. */
  const [isOpen, setIsOpen] = useState(!asksTools);
  /** A batch that spent its preview budget leaves an empty body, which reads as no arguments. */
  const diff = useMemo(
    () => (preview.skill != null && preview.body ? parseUnifiedDiff(preview.body) : undefined),
    [preview.skill, preview.body],
  );
  /** A skill's title already names it, so its folder and the generic ask add nothing. */
  const skillFolder = preview.skill != null ? `skills/${preview.skill}/` : undefined;
  const target =
    skillFolder != null && preview.target?.startsWith(skillFolder)
      ? preview.target.slice(skillFolder.length)
      : preview.target;
  /** Commands, code and JSON read left to right in every locale; a prompt follows its own text. */
  const codeDirection = preview.body ? 'ltr' : undefined;
  const isPrompt = preview.kind === 'schedule' || preview.kind === 'subscribe';
  const direction = isPrompt ? 'auto' : codeDirection;
  const empty =
    preview.kind === 'subscribe'
      ? 'com_ui_approval_subscribe_no_instructions'
      : 'com_ui_no_arguments';

  const hasTerms = preview.schedule != null || preview.subscribe != null;
  const terms = (
    <>
      {preview.schedule != null && (
        <ScheduleTerms
          schedule={preview.schedule}
          agent={preview.agent}
          days={preview.days}
          asksTools={asksTools}
          bare={bare}
          localize={localize}
        />
      )}
      {preview.schedule?.allTools && preview.agent != null && (
        <p
          className={classes(
            'text-text-primary text-sm wrap-anywhere',
            bare ? 'pt-1' : 'px-3 pb-3',
          )}
        >
          {localize('com_ui_schedule_all_tools', { agent: preview.agent })}
        </p>
      )}
      {preview.subscribe != null && (
        <SubscribeTerms
          subscribe={preview.subscribe}
          agent={preview.agent}
          asksTools={asksTools}
          bare={bare}
          localize={localize}
        />
      )}
    </>
  );

  return (
    <>
      {bare && hasTerms ? <div className="pb-2">{terms}</div> : terms}
      {diff != null && target ? (
        <DiffBand
          file={target}
          parsed={diff}
          localize={localize}
          label={localize(KIND_LABELS[preview.kind])}
        >
          {preview.truncated && (
            <p className="text-text-secondary border-border-medium border-t px-3 py-1.5 text-xs">
              {localize('com_ui_preview_truncated')}
            </p>
          )}
        </DiffBand>
      ) : (
        <div className={bare ? undefined : 'border-border-medium border-y'}>
          {asksTools ? (
            <div className={bare ? 'pb-1' : 'px-3 py-1'}>
              <Button
                type="button"
                size="bare-xs"
                variant="text-action"
                aria-expanded={isOpen}
                className="max-w-full min-w-0"
                onClick={() => setIsOpen((value) => !value)}
              >
                <ChevronRight
                  aria-hidden="true"
                  className={classes(
                    'size-3.5 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none',
                    isOpen ? 'rotate-90' : 'rtl:-scale-x-100',
                  )}
                />
                <span className="shrink-0">{localize(KIND_LABELS[preview.kind])}</span>
                {!isOpen && (
                  <span aria-hidden="true" dir="auto" className="min-w-0 truncate font-normal">
                    {preview.body.slice(0, LINE) || localize(empty)}
                  </span>
                )}
              </Button>
            </div>
          ) : (
            (!bare || isPrompt) && (
              <p
                className={classes(
                  'text-text-secondary text-xs font-medium',
                  bare ? 'pb-1' : 'px-3 pt-2 pb-1',
                )}
              >
                {localize(KIND_LABELS[preview.kind])}
              </p>
            )
          )}
          {isOpen && (
            <pre
              /* A whole prompt can be longer than its box, which the keyboard has to scroll too. A
               * bare one scrolls in the frame around it. */
              {...(isPrompt &&
                !bare && {
                  role: 'region',
                  tabIndex: 0,
                  'aria-label': localize(KIND_LABELS[preview.kind]),
                })}
              dir={direction}
              className={classes(
                'text-text-primary text-xs leading-5 break-words whitespace-pre-wrap',
                !bare && 'max-h-52 overflow-auto px-3 pt-0.5 pb-2.5',
                isPrompt ? 'font-sans' : 'font-mono',
              )}
            >
              {preview.body || localize(empty)}
            </pre>
          )}
          {preview.truncated && (
            <p
              className={classes(
                'text-text-secondary text-xs',
                bare ? 'pt-1' : 'border-border-medium border-t px-3 py-1.5',
              )}
            >
              {localize('com_ui_preview_truncated')}
            </p>
          )}
        </div>
      )}
      {bare && preview.workspace && (
        <p className="text-text-secondary pt-1 text-xs wrap-anywhere">
          {localize('com_ui_code_workspace')}: <bdi>{preview.workspace}</bdi>
        </p>
      )}
      {bare && preview.folder && (
        <p
          className={classes(
            'text-text-secondary text-xs wrap-anywhere',
            !preview.workspace && 'pt-1',
          )}
        >
          {localize('com_ui_command_folder')}: <bdi>{preview.folder}</bdi>
        </p>
      )}
    </>
  );
}

export type ApprovalCardProps = {
  actionId: string;
  toolCallId: string;
  toolName: string;
  preview: ApprovalPreview;
  localize: ApprovalReviewCopy;
  /** The call's place in a batch, shown before its title. Omitted for a single call. */
  index?: number;
  /** A decision already sent, where the card has no controls that could record it. */
  decision?: DecisionType;
  /** The controls ask what the agent may do, so the card keeps to what they do not say. */
  asksTools?: boolean;
  /** The decision controls, or the notice that stands in for them. */
  children: ReactNode;
};

/**
 * One paused call as a card: a mark and title with the call's description, a captioned preview
 * of what it will do, and the host's decision controls under it. The review panel stacks these
 * in its tray; pages that review a paused run draw the same card on their own.
 */
export default function ApprovalCard({
  actionId,
  toolCallId,
  toolName,
  preview,
  localize,
  index,
  decision,
  asksTools = false,
  children,
}: ApprovalCardProps): ReactElement {
  const { getDecision } = useApprovalContext();
  const descriptionKey =
    preview.skill == null ? approvalDescriptionKey(preview.description) : undefined;
  const description = descriptionKey != null ? localize(descriptionKey) : preview.description;
  const titleId = `approval-${toolCallId}`;

  return (
    <section
      aria-labelledby={titleId}
      /* Drawn on the tray's own fill, so the tray and its cards read as one surface; in a batch a
       * rule between cards is all that separates them. */
      className="border-border-medium shrink-0 not-first:border-t"
    >
      <div className={classes('flex items-start gap-3 p-3', asksTools && 'pb-1.5')}>
        <ActionMark
          toolName={toolName}
          skill={preview.skill != null}
          decision={decision ?? getDecision(actionId, toolCallId)?.decision}
        />
        <div className="flex min-h-8 min-w-0 flex-1 flex-col justify-center gap-0.5">
          <h3 id={titleId} className="text-text-primary text-sm font-medium wrap-anywhere">
            {index != null && (
              <span className="text-text-secondary font-normal tabular-nums">{`${index + 1}. `}</span>
            )}
            {previewTitle(preview, localize)}
          </h3>
          {!!description && (
            <p className="text-text-secondary text-sm wrap-anywhere">
              <bdi>{description}</bdi>
            </p>
          )}
          {preview.workspace && (
            <p className="text-text-secondary text-xs wrap-anywhere">
              {localize('com_ui_code_workspace')}: <bdi>{preview.workspace}</bdi>
            </p>
          )}
          {preview.folder && (
            <p className="text-text-secondary text-xs wrap-anywhere">
              {localize('com_ui_command_folder')}: <bdi>{preview.folder}</bdi>
            </p>
          )}
        </div>
      </div>
      <ApprovalBody preview={preview} asksTools={asksTools} localize={localize} />
      <div className="p-3">{children}</div>
    </section>
  );
}
