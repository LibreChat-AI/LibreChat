import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { readScheduleEnd } from '@librechat/chat';
import { Button, ErrorCard, Spinner } from '@librechat/client';
import { chosenItems, grantChoice, isKeepAccess, keepRevision } from 'librechat-data-provider';
import type { FollowChoiceProps } from '@librechat/chat/react';
import type { FollowAccess } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  accessEnd,
  accessHours,
  accessRequest,
  accessTime,
  blockedServers,
  endsEarly,
  hasGroup,
  offeredTools,
  readAsked,
  scheduleHours,
  splitTools,
} from '~/components/MCP/access';
import { useEventGrant, useEventOffer, useFollowedItems } from '~/data-provider/Events';
import GrantTools, { useGrantChoice } from '~/components/MCP/GrantTools';
import { useScheduleMCPOffer } from '~/data-provider/Schedules/consent';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { activityHref } from '~/components/Workspace/paths';
import RenewalNote from '~/components/MCP/RenewalNote';
import ToolNames from '~/components/MCP/ToolNames';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** The same card in the words of what it starts. */
const WORDS = {
  follow: {
    with: 'com_ui_follow_with',
    chosen: 'com_ui_follow_chosen',
    without: 'com_ui_follow_without',
    note: 'com_ui_follow_without_note',
    not: 'com_ui_follow_not',
  },
  schedule: {
    with: 'com_ui_schedule_with',
    chosen: 'com_ui_schedule_chosen',
    without: 'com_ui_schedule_without',
    note: 'com_ui_schedule_without_note',
    not: 'com_ui_schedule_not',
  },
} as const;

/** One whole answer. Its frame is the button; what it lists stays readable and can be opened. */
function Answer({
  title,
  isChosen,
  disabled,
  onChoose,
  children,
}: {
  title: string;
  isChosen: boolean;
  disabled: boolean;
  onChoose: () => void;
  children?: ReactNode;
}) {
  const noteId = useId();
  return (
    <div
      data-testid="follow-answer"
      className={cn(
        'rounded-theme-surface relative flex flex-col items-start gap-1 border px-3 py-1.5 max-md:py-3',
        isChosen
          ? 'border-border-xheavy ring-border-xheavy ring-1 ring-inset'
          : 'border-border-medium hover:border-border-heavy',
      )}
    >
      <Button
        type="button"
        size="bare"
        variant="row-content"
        disabled={disabled}
        aria-pressed={isChosen}
        aria-describedby={children == null ? undefined : noteId}
        className="whitespace-normal after:absolute after:inset-0"
        onClick={onChoose}
      >
        <span className="text-text-primary font-medium">{title}</span>
      </Button>
      {children != null && (
        <div id={noteId} className="text-text-secondary pointer-events-none relative text-xs">
          {children}
        </div>
      )}
    </div>
  );
}

const isSame = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((tool) => right.includes(tool));

/**
 * Whether the chat follows something or has a schedule made, and with which tools. What the agent
 * asks for is shown and never chosen for the person; each answer says all that a yes includes.
 */
export default function FollowChoice({
  subscribe,
  schedule,
  agent,
  active,
  access,
  allowed,
  disabled,
  onDecide,
  onReady,
}: FollowChoiceProps) {
  const localize = useLocalize();
  const words = WORDS[schedule ? 'schedule' : 'follow'];
  const { agentId = '', needs } = schedule ?? subscribe ?? {};
  const { subscription = '', days = 1, item } = subscribe ?? {};
  const isNew = subscription === '';
  const offer = useEventOffer(agentId, isNew && !schedule);
  const grant = useEventGrant(subscription, !isNew);
  const scheduled = useScheduleMCPOffer(schedule ? agentId : '');
  const own = isNew ? offer : grant;
  const query = schedule ? scheduled : own;
  const queryFailure = useQueryFailure(query, `${agentId}:${subscription}`);
  const followed = useFollowedItems(subscription, !isNew);
  const { refetch } = query;
  const [wasDisabled, setWasDisabled] = useState(disabled);
  const [recheck, setRecheck] = useState<{ state: 'idle' | 'loading' | 'failed'; run: number }>({
    state: 'idle',
    run: 0,
  });
  if (disabled !== wasDisabled) {
    setWasDisabled(disabled);
    if (wasDisabled && !disabled && refetch != null) {
      setRecheck((prev) => ({ state: 'loading', run: prev.run + 1 }));
    }
  }
  useEffect(() => {
    if (recheck.state !== 'loading') return;
    let alive = true;
    void Promise.resolve(refetch?.()).then(
      (result) => {
        if (!alive) return;
        const failed = (result as { isError?: boolean } | undefined)?.isError === true;
        setRecheck((prev) =>
          prev.run === recheck.run ? { ...prev, state: failed ? 'failed' : 'idle' } : prev,
        );
      },
      () => {
        if (alive) {
          setRecheck((prev) => (prev.run === recheck.run ? { ...prev, state: 'failed' } : prev));
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [recheck.state, recheck.run, refetch]);
  useEffect(() => {
    if (recheck.state === 'failed' && queryFailure == null && !query.isFetching) {
      setRecheck((prev) => ({ ...prev, state: 'idle' }));
    }
  }, [recheck.state, queryFailure, query.isFetching]);
  /** A choice is checked against the offer it was made from; background reads keep what is shown. */
  const hides = recheck.state !== 'idle' || (schedule != null && query.isFetching === true);
  const data = hides ? undefined : query.data;
  const failure = recheck.state === 'failed' || query.data == null ? queryFailure : null;
  const isRead = data != null && failure == null;
  useLayoutEffect(() => {
    onReady?.(isRead);
  }, [isRead, onReady]);
  const state = useGrantChoice(data, true, true);
  const [isPicking, setIsPicking] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  /** It opens under the answers, which fill a low window. */
  useEffect(() => {
    if (isPicking) list.current?.scrollIntoView({ block: 'nearest' });
  }, [isPicking]);
  const [picks, setPicks] = useState<string[] | null>(null);

  const name = agent ?? localize('com_ui_agent');
  const hours = useMemo(() => {
    if (!schedule) return days * 24;
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return scheduleHours(readScheduleEnd(schedule, zone)?.toISOString());
  }, [schedule, days]);
  const { held, allowed: keptTools, missing, absent } = readAsked(data, needs?.tools);
  const wanted = [...held, ...missing];
  const isYes = active === 'approve';
  const chosenAccess = isYes ? grantChoice(access) : undefined;
  const granted = chosenAccess ? chosenItems(chosenAccess) : null;
  const isAsked = granted != null && missing.length > 0 && isSame(granted, wanted);
  /** Ticked one by one, also before the card was closed and opened again. */
  const chosen = granted != null && !isAsked ? granted : null;
  const showsPicker = data?.offer != null && (isPicking || chosen != null);
  const keeps = isYes && isKeepAccess(access);
  const keptRev = keepRevision(access);
  const isStale =
    isYes &&
    ((keeps &&
      data != null &&
      (data.state !== 'active' || keptRev == null || data.revision !== keptRev)) ||
      (chosenAccess != null &&
        data != null &&
        (data.offer?.digest !== chosenAccess.offerDigest ||
          (chosenAccess.workspaceDigest ?? '') !== (data.offer.workspaceDigest ?? '') ||
          chosenAccess.expectedRevision !== data.revision)) ||
      (failure != null && access != null && access !== 'none'));
  useEffect(() => {
    if (isStale && !disabled) onDecide(null);
  }, [isStale, disabled, onDecide]);
  /** The list opens with what the chosen answer allows, and without one with what there is. */
  const answered = keeps ? held : granted;
  const ticked = picks ?? answered ?? (isYes && access === 'none' ? [] : state.other);

  const picked = data && splitTools(data, ticked);
  const counted = (items: readonly string[], key: TranslationKeys): TranslationKeys =>
    schedule && data && hasGroup(items, data.tools) ? 'com_ui_schedule_with_these' : key;
  const blocked = schedule && data ? blockedServers(data) : [];

  const choose = (next: FollowAccess | undefined) => {
    setIsPicking(false);
    setPicks(null);
    onDecide('approve', next);
  };
  const pick = (tools: string[]) => {
    setPicks(tools);
    const next = data && accessRequest(data, tools, hours);
    onDecide(next ? 'approve' : null, next);
  };
  const others = followed.data?.filter(
    (watch) => watch.tools !== false && watch.label !== item && watch.url !== item,
  );
  /** What is said of the end is said of the new access, unless nothing would be added. */
  const isKept = keptTools.length > 0 && missing.length === 0 && !showsPicker;

  return (
    <div className="flex flex-col gap-1.5" data-testid="follow-choice">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <p className="text-text-primary text-sm font-medium wrap-anywhere">
          {localize('com_ui_follow_question', { agent: name })}
        </p>
        {needs?.why && (
          <p className="text-text-secondary text-xs wrap-anywhere">
            {localize('com_ui_follow_why', { agent: name, why: needs.why })}
          </p>
        )}
      </div>
      {data == null && failure == null && <Spinner />}
      {failure != null && (
        <ErrorCard
          inline
          message={localize('com_ui_events_grant_unavailable')}
          manualRetryFailed={failure.manualRetryFailed}
          action={retryAction(failure, localize('com_ui_retry'))}
        />
      )}
      {data != null && missing.length > 0 && (
        <Answer
          title={localize(
            keptTools.length > 0 ? 'com_ui_follow_add' : counted(missing, words.with),
            {
              count: missing.length,
            },
          )}
          isChosen={isAsked}
          disabled={disabled}
          onChoose={() => choose(accessRequest(data, wanted, hours))}
        >
          {/* Once chosen nothing is folded away, so every name was there before Continue. */}
          <ToolNames items={missing} tools={data.tools} whole={isAsked} />
        </Answer>
      )}
      {data != null && keptTools.length > 0 && data.revision != null && (
        <Answer
          title={
            missing.length > 0
              ? localize('com_ui_follow_keep')
              : localize('com_ui_follow_has', { count: keptTools.length })
          }
          isChosen={keeps}
          disabled={disabled}
          onChoose={() => choose({ keep: data.revision! })}
        >
          <ToolNames items={keptTools} tools={data.tools} whole={keeps} />
        </Answer>
      )}
      {chosen != null && (
        <Answer
          title={localize(counted(chosen, words.chosen), { count: chosen.length })}
          isChosen
          disabled={disabled}
          onChoose={() => pick(chosen)}
        />
      )}
      {/* Side by side where they fit, so that no answer is below the edge of a low window. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] gap-1.5">
        <Answer
          title={localize(words.without)}
          isChosen={isYes && access === 'none'}
          disabled={disabled}
          onChoose={() => choose('none')}
        >
          {localize(words.note, { agent: name })}
        </Answer>
        {allowed.includes('reject') && (
          <Answer
            title={localize(words.not)}
            isChosen={active === 'reject'}
            disabled={disabled}
            onChoose={() => onDecide(active === 'reject' ? null : 'reject')}
          />
        )}
      </div>
      <div className="flex flex-wrap gap-1.5 empty:hidden">
        {data?.offer != null && offeredTools(data).length > 0 && (
          <Button
            type="button"
            size="compact-touch"
            variant="outline-tray"
            disabled={disabled}
            aria-expanded={showsPicker}
            onClick={() => {
              setPicks(null);
              setIsPicking((value) => !value);
            }}
          >
            {localize('com_ui_events_notice_choose')}
          </Button>
        )}
        {allowed.includes('respond') && (
          <Button
            type="button"
            size="compact-touch"
            variant="outline-tray"
            disabled={disabled}
            aria-pressed={active === 'respond'}
            onClick={() => onDecide(active === 'respond' ? null : 'respond')}
          >
            {localize('com_ui_respond')}
          </Button>
        )}
      </div>
      {showsPicker && data != null && picked != null && (
        <div ref={list} className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          <GrantTools
            choosing
            data={data}
            busy={disabled}
            state={{
              ...state,
              choice: picked.allow,
              other: picked.tools,
              /** Asking before each use is set where the access is changed. */
              canAsk: false,
              setTools: (server, tools) =>
                pick(chosenItems({ ...picked, allow: { ...picked.allow, [server]: tools } })),
              setOther: (tools) => pick(chosenItems({ ...picked, tools })),
              allowEverything: () => pick(offeredTools(data)),
            }}
          />
        </div>
      )}
      {blocked.length > 0 && (
        <p className="text-text-secondary text-xs wrap-anywhere">
          {localize('com_ui_schedule_blocked', { servers: blocked.join(', ') })}
        </p>
      )}
      {absent.length > 0 && (
        <p className="text-text-secondary text-xs wrap-anywhere">
          {localize('com_ui_access_absent', { tools: absent.join(', ') })}
        </p>
      )}
      {data != null && (keptTools.length > 0 || missing.length > 0 || showsPicker) && (
        <div className="text-text-secondary flex flex-col gap-1 text-xs">
          {isKept ? (
            <>
              {data.expiresAtMs != null && (
                <p>
                  {localize('com_ui_schedule_consent_deadline', {
                    time: accessTime(data.expiresAtMs),
                  })}
                </p>
              )}
              {data.renewsOnSignIn && <p>{localize('com_ui_schedule_consent_renews')}</p>}
            </>
          ) : (
            <>
              <p>{localize('com_ui_access_until', { time: accessTime(accessEnd(data, hours)) })}</p>
              {data.offer && <RenewalNote hours={accessHours(data, hours)} offer={data.offer} />}
            </>
          )}
          {schedule == null && (
            <p>
              {others?.length
                ? localize('com_ui_follow_covers', { count: others.length })
                : localize('com_ui_follow_covers_all', { agent: name })}
            </p>
          )}
          {schedule != null && endsEarly(data, hours) && (
            <p>{localize('com_ui_schedule_access_early')}</p>
          )}
          <Link
            target="_blank"
            rel="noopener"
            className="self-start underline underline-offset-2"
            to={activityHref(isNew ? '' : `subscription=${encodeURIComponent(subscription)}`)}
          >
            {localize('com_ui_access_change')}
          </Link>
        </div>
      )}
    </div>
  );
}
