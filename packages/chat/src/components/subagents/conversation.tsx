import { useContext, useMemo, useState } from 'react';
import { Radio } from 'lucide-react';
import { ContentTypes } from 'librechat-data-provider';
import {
  cn,
  Button,
  Shimmer,
  ErrorCard,
  Collapsible,
  useLocalize,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@librechat/client';
import type { TMessage, TMessageContentParts } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ChildConversationTurn } from '../../react/subagents/adapters';
import type { ToolContentQuery } from '../../react/parts/disclosure';
import type { TaskContentScope } from '../../react/subagents/scope';
import type { TurnAuthor } from '../../react/subagents/author';
import type { RetryLoad } from '../../react/retry';
import { AskAnswerHostProvider, useAskAnswerHost, useLiveAskPauses } from '../../react/parts/ask';
import { isAbnormalTerminalStatus, isLiveSubagentStatus } from '../../react/subagents/status';
import { SubagentActivityContent, SubagentStatus, getActivityContent } from './transcript';
import { MessagePartsHostProvider, useMessagePartsHost } from '../../react/host';
import SystemEventHeader, { SystemEventIcon } from '../messages/SystemEvent';
import { ChatContext, ResumePendingContext } from '../../react/chat/context';
import { useSearchResultsByTurn } from '../messages/useSearchResultsByTurn';
import { TaskContentScopeContext } from '../../react/subagents/scope';
import { SubagentCallerContext } from '../../react/subagents/author';
import { hasTerminalOutcome } from '../../react/subagents/outcome';
import MinimalHoverButtons from '../messages/MinimalHoverButtons';
import { standardContent } from '../../react/subagents/adapters';
import { ErrorSourceProvider } from '../../react/messages/error';
import { ReplyMemoriesContext } from '../../react/parts/memory';
import { isDeniedError, useRetryLoad } from '../../react/retry';
import { useChatSurface } from '../../react/subagents/surface';
import { useSubagentsHost } from '../../react/subagents/host';
import ResumeAuthorHeader from '../parts/ResumeAuthorHeader';
import { AuthorContext } from '../../react/messages/author';
import { messageFooterClasses } from '../messages/styles';
import { isEmptyContentPart } from '../../core/content';
import { renderContentParts } from '../contentRenderer';
import { ElapsedTimer } from '../messages/Elapsed';
import MessageRow from '../messages/MessageRow';

type ConversationRecovery = Omit<TaskContentScope, 'taskId'> & {
  selectedTaskId: string;
  ready: boolean;
};

const RESUME_AUTHOR_HEADER = <ResumeAuthorHeader />;
const TRIGGER_LABELS = {
  parent_dispatch: 'com_ui_subagent_trigger_parent_dispatch',
  parent_continuation: 'com_ui_subagent_trigger_parent_continuation',
  external_event: 'com_ui_subagent_trigger_external_event',
} as const satisfies Record<ChildConversationTurn['trigger']['kind'], string>;

function ExternalEventIcon() {
  return (
    <SystemEventIcon>
      <Radio size={14} />
    </SystemEventIcon>
  );
}

function ExternalEventTrigger({
  turn,
  fullWidth,
}: {
  turn: ChildConversationTurn;
  fullWidth: boolean;
}) {
  const localize = useLocalize();
  const [expanded, setExpanded] = useState(false);
  const details = turn.trigger.externalEvent;
  const label = localize('com_ui_subagent_trigger_external_event');
  let body: ReactNode;
  if (details == null) {
    body = (
      <div className="text-text-secondary flex items-center gap-2 py-1 text-sm">
        <SystemEventHeader icon={<ExternalEventIcon />} label={label} />
      </div>
    );
  } else {
    body = (
      <Collapsible
        open={expanded}
        onOpenChange={setExpanded}
        className="[--collapsible-duration:0.2s] [--collapsible-ease:cubic-bezier(0.23,1,0.32,1)]"
      >
        <CollapsibleTrigger asChild>
          <Button type="button" variant="disclosure" size="bare">
            <SystemEventHeader
              icon={<ExternalEventIcon />}
              label={label}
              detail={`${details.eventType} · ${details.sourceType}`}
              expanded={expanded}
            />
            <span className="sr-only">{details.occurredAt}</span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent motion="height" className="overflow-hidden">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
            <dt>{localize('com_ui_subagent_event_type')}</dt>
            <dd className="text-text-primary break-words">{details.eventType}</dd>
            <dt>{localize('com_ui_subagent_event_source')}</dt>
            <dd className="text-text-primary break-words">{details.sourceType}</dd>
            <dt>{localize('com_ui_subagent_event_received')}</dt>
            <dd className="text-text-primary break-words">
              {new Date(details.occurredAt).toLocaleString()}
            </dd>
            {details.expectedActionToolName != null && (
              <>
                <dt>{localize('com_ui_subagent_event_expected_action')}</dt>
                <dd className="text-text-primary break-words">{details.expectedActionToolName}</dd>
              </>
            )}
          </dl>
        </CollapsibleContent>
      </Collapsible>
    );
  }
  return (
    <MessageRow
      id={`${turn.taskId}:trigger`}
      icon={<ExternalEventIcon />}
      label={label}
      footer={null}
      timestamp={turn.trigger.createdAt ?? details?.occurredAt}
      ariaLabel={label}
      headerPrefix=""
      isCreatedByUser={true}
      systemLabel={localize('com_ui_system_event')}
      fullWidth={fullWidth}
    >
      {body}
    </MessageRow>
  );
}

/** A parent agent's briefing or follow-up is the user side of this conversation
 *  with the parent as its author, so it is main chat's user turn under the
 *  parent's name and face. Only an external event, which no agent wrote, stays
 *  a system turn. */
function TriggerMessage({
  turn,
  fullWidth,
  parentAuthor,
}: {
  turn: ChildConversationTurn;
  fullWidth: boolean;
  parentAuthor: TurnAuthor;
}) {
  const host = useMessagePartsHost();
  const showThinking = host.useShowThinking();
  const localize = useLocalize();
  const label = localize(TRIGGER_LABELS[turn.trigger.kind]);
  const content = useMemo<TMessageContentParts[]>(
    () =>
      turn.trigger.summary === ''
        ? []
        : [
            {
              type: ContentTypes.TEXT,
              text: turn.trigger.summary,
            } as TMessageContentParts,
          ],
    [turn.trigger.summary],
  );
  const message = useMemo<TMessage>(
    () => ({
      messageId: `${turn.taskId}:trigger`,
      parentMessageId: null,
      conversationId: null,
      isCreatedByUser: true,
      text: '',
      content,
    }),
    [content, turn.taskId],
  );
  if (turn.trigger.kind === 'external_event') {
    return <ExternalEventTrigger turn={turn} fullWidth={fullWidth} />;
  }
  const briefing = turn.briefing === true;
  const writing = localize('com_ui_subagent_briefing');
  let footer: ReactNode = <MinimalHoverButtons message={message} agentThread />;
  if (briefing) {
    /** The brief is still being written: nothing to copy yet, and the sweep says so. */
    footer =
      content.length > 0 ? (
        <div className={cn('text-text-secondary mt-1 flex justify-end', messageFooterClasses)}>
          <Shimmer>{writing}</Shimmer>
        </div>
      ) : null;
  }
  let body: ReactNode = <div className="text-text-secondary text-sm italic">{label}</div>;
  if (content.length > 0) {
    body = (host.renderContentParts ?? renderContentParts)({
      content,
      messageId: `${turn.taskId}:trigger`,
      conversationId: null,
      isCreatedByUser: true,
      showThinking,
      isLast: false,
      isSubmitting: false,
      isLatestMessage: false,
    });
  } else if (briefing) {
    body = (
      <div className="text-text-secondary text-sm italic">
        <Shimmer>{writing}</Shimmer>
      </div>
    );
  }
  return (
    <MessageRow
      id={`${turn.taskId}:trigger`}
      icon={parentAuthor.icon}
      label={parentAuthor.name}
      footer={footer}
      timestamp={turn.trigger.createdAt}
      ariaLabel={label}
      headerPrefix=""
      isCreatedByUser={true}
      showAuthor
      fullWidth={fullWidth}
    >
      {body}
      {turn.trigger.summaryTruncated === true && (
        <div className="text-text-secondary mt-1 text-xs italic">
          {localize('com_ui_subagent_trigger_truncated')}
        </div>
      )}
    </MessageRow>
  );
}

/**
 * The child's side of a turn whose brief is still being written. Nothing has been started, so
 * there is no activity, status or elapsed time to show: only who will take the brief, and when.
 */
function PendingChildMessage({
  turn,
  author,
  fullWidth,
}: {
  turn: ChildConversationTurn;
  author: TurnAuthor;
  fullWidth: boolean;
}) {
  const localize = useLocalize();
  return (
    <MessageRow
      id={`${turn.taskId}:assistant`}
      icon={author.icon}
      label={author.name}
      footer={<div className={cn('mt-1', messageFooterClasses)} />}
      ariaLabel={author.name}
      headerPrefix=""
      isCreatedByUser={false}
      fullWidth={fullWidth}
    >
      <p className="text-text-secondary text-sm" data-subagent-pending>
        {localize('com_ui_subagent_starts_after_brief')}
      </p>
    </MessageRow>
  );
}

function ChildMessage({
  turn,
  state,
  author,
  conversationId,
  fullWidth,
  onCancelControl,
  detailState,
  onLoadDetails,
  toolContentQuery,
  notice,
  failure,
  hideError,
}: {
  notice?: ReactNode;
  toolContentQuery?: ToolContentQuery;
  turn: ChildConversationTurn;
  state: 'ready' | 'loading' | 'error';
  author: TurnAuthor;
  conversationId?: string | null;
  fullWidth: boolean;
  onCancelControl?: (controlId: string) => void;
  detailState?: 'idle' | 'loading' | 'unavailable' | 'error';
  onLoadDetails?: () => void;
  failure?: RetryLoad;
  hideError?: boolean;
}) {
  const localize = useLocalize();
  const host = useMessagePartsHost();
  const activity = turn.activity;
  const content = useMemo(() => getActivityContent(activity), [activity]);
  const outcomeContent = useMemo<TMessageContentParts[] | undefined>(() => {
    const outcome = turn.outcome;
    if (
      isLiveSubagentStatus(activity.status) ||
      !outcome?.text ||
      hasTerminalOutcome(content, outcome, activity.status)
    )
      return undefined;
    return [{ type: ContentTypes.TEXT, text: outcome.text, phase: 'final_answer' }];
  }, [content, turn.outcome, activity.status]);
  const message = useMemo<TMessage>(
    () => ({
      messageId: activity.messageId ?? `${turn.taskId}:assistant`,
      parentMessageId: `${turn.taskId}:trigger`,
      conversationId: conversationId ?? null,
      isCreatedByUser: false,
      text: '',
      content: outcomeContent == null ? content : [...content, ...outcomeContent],
    }),
    [content, outcomeContent, conversationId, activity.messageId, turn.taskId],
  );
  const searchResults = useSearchResultsByTurn(activity.attachments);
  const messageAuthor = useMemo(() => ({ icon: author.icon, label: author.name }), [author]);
  /** Any call in this turn's content is the child's own. */
  const caller = useMemo(
    () => ({ agentId: author.agentId, name: author.name }),
    [author.agentId, author.name],
  );
  const detailsLimited = activity.activityTruncated === true;
  let limitedNotice: ReactNode;
  if (detailsLimited && onLoadDetails != null && detailState !== 'unavailable') {
    limitedNotice = (
      <Button type="button" variant="ghost" size="sm" onClick={onLoadDetails}>
        {detailState === 'error' ? localize('com_ui_retry') : localize('com_ui_load_more')}
      </Button>
    );
  } else {
    limitedNotice = localize('com_ui_subagent_activity_details_unavailable');
  }
  let footerContent: ReactNode = null;
  if (isAbnormalTerminalStatus(activity.status)) {
    footerContent = <SubagentStatus activity={activity} />;
  } else if (isLiveSubagentStatus(activity.status)) {
    const triggeredAt = turn.trigger.createdAt ?? turn.trigger.externalEvent?.occurredAt;
    const startedAt = triggeredAt == null ? NaN : Date.parse(triggeredAt);
    footerContent = <ElapsedTimer start={Number.isFinite(startedAt) ? startedAt : undefined} />;
  }
  /** The main chat footer's own metrics, held whether or not anything occupies
   *  the slot: the timer leaving at completion must not step the turns below it
   *  upward, and the reading has to be sized by the same `text-xs` its main
   *  chat counterpart inherits rather than by the panel's body size. */
  const footer = (
    <div className={cn('mt-1 flex justify-start gap-3', messageFooterClasses)}>
      {footerContent}
      {!isLiveSubagentStatus(activity.status) && (
        <MinimalHoverButtons message={message} searchResults={searchResults} agentThread />
      )}
    </div>
  );
  return (
    <MessageRow
      id={message.messageId}
      icon={author.icon}
      label={author.name}
      footer={footer}
      ariaLabel={author.name}
      headerPrefix=""
      isCreatedByUser={false}
      fullWidth={fullWidth}
    >
      {notice}
      <AuthorContext.Provider value={messageAuthor}>
        <SubagentCallerContext.Provider value={caller}>
          <ErrorSourceProvider message={message}>
            <SubagentActivityContent
              activity={activity}
              activityId={message.messageId}
              content={content}
              authorHeader={RESUME_AUTHOR_HEADER}
              searchResults={searchResults}
              toolContentQuery={toolContentQuery}
              state={state}
              showPrompt={false}
              conversationId={conversationId}
              underHeaderIcon
              onCancelControl={onCancelControl}
              failure={failure}
              hideError={hideError}
            />
            {outcomeContent != null && (
              <ReplyMemoriesContext.Provider value={null}>
                {(host.renderContentParts ?? renderContentParts)({
                  content: outcomeContent,
                  messageId: message.messageId,
                  conversationId: conversationId ?? null,
                  isCreatedByUser: false,
                  isSubmitting: false,
                  isLast: true,
                  isLatestMessage: false,
                  showThinking: false,
                })}
              </ReplyMemoriesContext.Provider>
            )}
          </ErrorSourceProvider>
        </SubagentCallerContext.Provider>
      </AuthorContext.Provider>
      {detailsLimited && detailState !== 'loading' && (
        <div className="text-text-secondary mt-2 text-xs">{limitedNotice}</div>
      )}
      {detailState === 'loading' && (
        <div className="text-text-secondary mt-2 text-xs" aria-live="polite">
          {localize('com_ui_loading')}
        </div>
      )}
    </MessageRow>
  );
}

function RecoveredChildMessage({
  recovery,
  ...props
}: React.ComponentProps<typeof ChildMessage> & { recovery?: ConversationRecovery }) {
  const localize = useLocalize();
  const { useTaskContent, useToolContent } = useSubagentsHost();
  const scope = useMemo<TaskContentScope>(
    () => ({
      parentConversationId: recovery?.parentConversationId ?? '',
      threadId: recovery?.threadId ?? '',
      taskId: props.turn.taskId,
    }),
    [recovery?.parentConversationId, recovery?.threadId, props.turn.taskId],
  );
  const recovered = useTaskContent(scope, {
    enabled:
      recovery != null &&
      props.turn.contentRecoveryAvailable !== false &&
      (props.turn.taskId !== recovery.selectedTaskId ||
        recovery.ready ||
        !isLiveSubagentStatus(props.turn.activity.status)),
  });
  const [reread, setReread] = useState<'idle' | 'loading' | 'settled'>('idle');
  const snapshot = props.turn.contentRecoveryAvailable === false ? undefined : recovered.data;
  /** Recovered content stands in for the turn's activity once it has anything to show. */
  const replaced = useMemo(
    () => snapshot?.content.some((part) => part != null && !isEmptyContentPart(part)) === true,
    [snapshot],
  );
  const turn = useMemo(() => {
    if (snapshot == null) {
      return {
        ...props.turn,
        activity: {
          ...props.turn.activity,
          content: standardContent(getActivityContent(props.turn.activity), 'hidden'),
        },
      };
    }
    return {
      ...props.turn,
      activity: {
        ...props.turn.activity,
        messageId: snapshot.messageId,
        content: standardContent(
          replaced ? snapshot.content : getActivityContent(props.turn.activity),
          'hidden',
        ),
        status: snapshot.status,
        activityTruncated: replaced
          ? snapshot.throughSequence < snapshot.targetThroughSequence ||
            (!isLiveSubagentStatus(snapshot.status) && snapshot.recovery === 'partial')
          : props.turn.activity.activityTruncated,
      },
    };
  }, [props.turn, replaced, snapshot]);
  /** Recovered parts come from the task's content, so only reading it again can fill a short
   *  capture: the thread view's exact read would leave them on screen unchanged. */
  let onLoadDetails = props.onLoadDetails;
  let detailState = props.detailState;
  if (replaced) {
    const settle = () => setReread('settled');
    onLoadDetails = () => {
      if (reread === 'loading') {
        return;
      }
      setReread('loading');
      void Promise.resolve(recovered.refetch()).then(settle, settle);
    };
    detailState = reread === 'settled' ? 'unavailable' : reread;
    if (
      reread === 'settled' &&
      recovered.isError &&
      !recovered.isUnavailable &&
      !isDeniedError(recovered.error)
    ) {
      detailState = 'error';
    }
  }
  const recoveryActive = props.turn.contentRecoveryAvailable !== false && !recovered.isUnavailable;
  const recoveryFailure = useRetryLoad({
    isError: recoveryActive && recovered.isError,
    error: recovered.error,
    isFetching: recovered.isFetching,
    active: recoveryActive,
    scope: `${scope.parentConversationId}:${scope.threadId}:${scope.taskId}`,
    retry: recovered.refetch,
  });
  const notice = recoveryFailure.visible ? (
    <ErrorCard
      className="mb-2"
      message={localize('com_ui_conversation_load_error')}
      manualRetryFailed={recoveryFailure.manualRetryFailed}
      action={recoveryFailure.action(localize('com_ui_retry'))}
    />
  ) : undefined;
  return (
    <TaskContentScopeContext.Provider value={scope}>
      <ChildMessage
        {...props}
        turn={turn}
        state={
          recovered.data == null || props.turn.contentRecoveryAvailable === false
            ? props.state
            : 'ready'
        }
        toolContentQuery={useToolContent}
        notice={notice}
        detailState={detailState}
        onLoadDetails={onLoadDetails}
      />
    </TaskContentScopeContext.Provider>
  );
}

export default function SubagentConversation({
  turns,
  author,
  parentAuthor,
  conversationId,
  stateByTask,
  controllableTaskId,
  onCancelControl,
  detailStateByTask,
  onLoadTurnDetails,
  interactive = false,
  toolContentQueries,
  recovery,
  threadFailure,
  hideError = false,
}: {
  recovery?: ConversationRecovery;
  /** Task-authorized preview hooks, backed by the recovery API rather than child message reads. */
  toolContentQueries?: ReadonlyMap<string, ToolContentQuery>;
  turns: ChildConversationTurn[];
  /** Only foreground children share their parent's live approval scope. */
  interactive?: boolean;
  /** The child agent: every assistant turn's header. */
  author: TurnAuthor;
  /** The agent that briefs the child: every parent-written turn's header. */
  parentAuthor: TurnAuthor;
  conversationId?: string | null;
  stateByTask?: ReadonlyMap<string, 'ready' | 'loading' | 'error'>;
  controllableTaskId?: string;
  onCancelControl?: (taskId: string, controlId: string) => void;
  detailStateByTask?: ReadonlyMap<string, 'idle' | 'loading' | 'unavailable' | 'error'>;
  onLoadTurnDetails?: (taskId: string) => void;
  threadFailure?: RetryLoad;
  hideError?: boolean;
}): ReactNode {
  const { maximizeChatSpace: fullWidth } = useChatSurface();
  const parentChat = useContext(ChatContext);
  const saveDrafts = useAskAnswerHost();
  const liveAskPauses = useLiveAskPauses();
  const host = useMessagePartsHost();
  const contentHost = useSubagentsHost().useChildPartsHost(host);
  const Message = recovery == null ? ChildMessage : RecoveredChildMessage;
  return (
    <ResumePendingContext.Provider value={false}>
      <ChatContext.Provider value={interactive ? parentChat : null}>
        <AskAnswerHostProvider
          saveDrafts={saveDrafts}
          liveAskPauses={interactive ? liveAskPauses : null}
        >
          <MessagePartsHostProvider host={contentHost}>
            <div className="flex flex-col gap-6 py-4" data-subagent-conversation>
              {turns.map((turn) => (
                <section
                  key={turn.taskId}
                  className="flex flex-col gap-4"
                  data-subagent-thread-turn={turn.taskId}
                >
                  <div className="px-4">
                    <TriggerMessage turn={turn} fullWidth={fullWidth} parentAuthor={parentAuthor} />
                  </div>
                  <div className="px-4">
                    {turn.briefing === true ? (
                      <PendingChildMessage turn={turn} author={author} fullWidth={fullWidth} />
                    ) : (
                      <Message
                        turn={turn}
                        recovery={recovery}
                        author={author}
                        conversationId={conversationId}
                        fullWidth={fullWidth}
                        state={stateByTask?.get(turn.taskId) ?? 'ready'}
                        failure={
                          stateByTask?.get(turn.taskId) === 'error' ? threadFailure : undefined
                        }
                        hideError={hideError}
                        onCancelControl={
                          onCancelControl == null || turn.taskId !== controllableTaskId
                            ? undefined
                            : (controlId) => onCancelControl(turn.taskId, controlId)
                        }
                        toolContentQuery={toolContentQueries?.get(turn.taskId)}
                        detailState={detailStateByTask?.get(turn.taskId)}
                        onLoadDetails={
                          turn.activity.activityTruncated !== true || onLoadTurnDetails == null
                            ? undefined
                            : () => onLoadTurnDetails(turn.taskId)
                        }
                      />
                    )}
                  </div>
                </section>
              ))}
            </div>
          </MessagePartsHostProvider>
        </AskAnswerHostProvider>
      </ChatContext.Provider>
    </ResumePendingContext.Provider>
  );
}
