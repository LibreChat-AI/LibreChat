import { useCallback, useEffect, useRef, useState } from 'react';
import { Provider } from 'jotai';
import { isAxiosError } from 'axios';
import { Button, ErrorCard } from '@librechat/client';
import { buildApprovalPreviews } from '@librechat/chat';
import { ErrorTypes, ViolationTypes } from 'librechat-data-provider';
import {
  ApprovalCard,
  ToolApproval,
  ToolInputCard,
  AnsweredInputs,
  AnsweredQuestions,
} from '@librechat/chat/components';
import type { Agents, ResponseReviewDecision, ResponseReviewView } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { ResumeSubmitTransport } from '~/components/Chat/Messages/Content/ApprovalContext';
import ApprovalProvider, {
  ResumeSubmitContext,
} from '~/components/Chat/Messages/Content/ApprovalContext';
import AskUserQuestion from '~/components/Chat/Messages/Content/AskUserQuestion';
import { useGetAgentByIdQuery, useMCPServersQuery } from '~/data-provider';
import { useResponseReviewDecision } from '~/data-provider/Responses';
import { useResponseInteraction } from './Controls';
import useDeadline from './useDeadline';
import { useLocalize } from '~/hooks';

/** Why a submission failed, as the page says it. */
const FAILURES = {
  unconfirmed: 'com_ui_response_review_decision_error',
  invalid: 'com_ui_response_review_decision_invalid',
  balance: 'com_error_token_balance_hidden',
} as const;

type PendingAction = NonNullable<ResponseReviewView['pendingAction']>;
type ToolDecision = NonNullable<ResponseReviewDecision['decisions']>[number];

/** What was decided about a call, as the page says it once the decision is sent. */
const DECIDED = {
  approve: 'com_ui_response_review_approved',
  reject: 'com_ui_response_review_rejected',
  edit: 'com_ui_response_review_edited',
  respond: 'com_ui_response_review_answered',
} as const;

interface ReviewProps {
  review: ResponseReviewView;
  userId: string;
  tenantId?: string;
  refresh: () => Promise<{ data?: ResponseReviewView; isError: boolean }>;
  pending?: boolean;
}

export default function Review(props: ReviewProps) {
  return (
    <Provider
      key={JSON.stringify([
        props.userId,
        props.tenantId,
        props.review.responseId,
        props.review.pendingAction?.actionId,
      ])}
    >
      <ApprovalProvider pendingAction={props.review.pendingAction}>
        <Decision {...props} />
      </ApprovalProvider>
    </Provider>
  );
}

function Decision({ review, userId, tenantId, refresh, pending = false }: ReviewProps) {
  const localize = useLocalize();
  const mutation = useResponseReviewDecision(review.responseId, userId, tenantId);
  const [attempt, setAttempt] = useState<ResponseReviewDecision>();
  const [failure, setFailure] = useState<keyof typeof FAILURES>();
  const [submitted, setSubmitted] = useState(false);
  const inFlight = useRef(false);
  const enabled = useResponseInteraction();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const current = useRef({ review, enabled });
  current.current = { review, enabled };
  const action = review.pendingAction;
  const expired = useDeadline(action?.expiresAt);
  const running = review.status === 'queued' || review.status === 'in_progress';
  const actionAvailable = running && review.canSubmitDecision === true && !expired;
  const available = enabled && actionAvailable;
  const showUnavailable = !actionAvailable || (!enabled && !pending);
  const saved = review.pendingDecision?.decision ?? attempt;
  const submit = useCallback(
    async (decision: ResponseReviewDecision) => {
      const { review: latest, enabled: interactive } = current.current;
      const pending = latest.pendingAction;
      if (
        !mounted.current ||
        !interactive ||
        inFlight.current ||
        !latest.canSubmitDecision ||
        !['queued', 'in_progress'].includes(latest.status) ||
        !pending ||
        pending.actionId !== decision.actionId ||
        (pending.expiresAt != null && pending.expiresAt <= Date.now())
      )
        throw new Error('Response review is unavailable');
      inFlight.current = true;
      setFailure(undefined);
      setSubmitted(false);
      setAttempt(decision);
      try {
        await mutation.mutateAsync(decision);
        if (!mounted.current) throw new Error('Response review is unavailable');
        setSubmitted(true);
      } catch (error) {
        if (!mounted.current) throw error;
        const response = isAxiosError<{ error?: string }>(error) ? error.response : undefined;
        const exhausted =
          response?.status === 429 && response.data?.error === ViolationTypes.TOKEN_BALANCE;
        /** The card of a tool's question says itself what the content rules found. */
        const filtered =
          response?.status === 400 && response.data?.error === ErrorTypes.CONTENT_FILTER_BLOCK;
        setFailure(exhausted ? 'balance' : 'unconfirmed');
        // The request may already have reserved a durable decision. Keep the exact
        // attempt immutable until the owner's refreshed view confirms its state.
        const refreshed = await refresh().catch(() => undefined);
        const rejected =
          exhausted ||
          /** Always answered before anything is saved. */
          response?.status === 400 ||
          (response?.status === 403 && response.data?.error === 'response_decision_rejected');
        if (
          mounted.current &&
          rejected &&
          !latest.pendingDecision &&
          refreshed &&
          !refreshed.isError &&
          refreshed.data?.responseId === latest.responseId &&
          refreshed.data.pendingAction?.actionId === decision.actionId &&
          !refreshed.data.pendingDecision
        ) {
          setAttempt(undefined);
          const explained = filtered && decision.inputs != null;
          if (!exhausted) setFailure(explained ? undefined : 'invalid');
        }
        throw error;
      } finally {
        inFlight.current = false;
      }
    },
    [mutation, refresh],
  );
  const transport: ResumeSubmitTransport = {
    submitAskAnswer: (actionId, resolution) => {
      if (saved) throw new Error('Response review is unavailable');
      return submit({
        actionId,
        ...(typeof resolution === 'string' ? { answer: resolution } : { answers: resolution }),
      });
    },
    submitToolApproval: (actionId, decisions) => {
      if (saved) throw new Error('Response review is unavailable');
      return submit({ actionId, decisions });
    },
    ...(action?.payload.type === 'tool_input' && {
      toolInputs: {
        payload: action.payload,
        submit: (actionId, inputs) => {
          if (saved) throw new Error('Response review is unavailable');
          return submit({ actionId, inputs });
        },
      },
    }),
  };

  if (!action && !saved) return null;
  return (
    <section aria-label={localize('com_ui_response_review_decision')} className="space-y-3">
      {showUnavailable && (
        <p role="status">
          {localize(expired ? 'com_ui_approval_expired' : 'com_ui_response_review_disabled')}
        </p>
      )}
      {failure && <ErrorCard message={localize(FAILURES[failure])} />}
      {saved && (
        <>
          <p>{localize('com_ui_response_review_saved')}</p>
          <Saved decision={saved} action={action} />
          {submitted && <p role="status">{localize('com_ui_response_review_decision_queued')}</p>}
          {!submitted && (
            <Button
              disabled={!available || mutation.isLoading || saved.actionId !== action?.actionId}
              onClick={() => void submit(saved).catch(() => {})}
            >
              {localize(mutation.isLoading ? 'com_ui_submitting' : 'com_ui_retry')}
            </Button>
          )}
        </>
      )}
      {!saved && actionAvailable && action && (
        <fieldset disabled={!available} aria-disabled={!available}>
          <ResumeSubmitContext.Provider value={transport}>
            <Requests action={action} />
          </ResumeSubmitContext.Provider>
        </fieldset>
      )}
    </section>
  );
}

/** The decision that was sent, beside what it answers. */
function Saved({ decision, action }: { decision: ResponseReviewDecision; action?: PendingAction }) {
  const localize = useLocalize();
  const { actionId, answer, answers, inputs, decisions } = decision;
  const payload = action?.actionId === actionId ? action.payload : undefined;
  let content: ReactNode;
  if (payload?.type === 'tool_input' && inputs) {
    content = <ToolInputs payload={payload} actionId={actionId} answers={inputs} />;
  } else if (payload?.type === 'tool_approval' && decisions) {
    content = <Calls payload={payload} actionId={actionId} decisions={decisions} />;
  } else if (payload?.type === 'ask_user_question') {
    content = (
      <div className="flex flex-col gap-4 p-4">
        <AnsweredQuestions
          question={payload.question}
          questions={payload.questions}
          answer={answer}
          answers={answers}
        />
      </div>
    );
  } else {
    /** What was asked is no longer known, so the decision stands on its own. */
    const words = answer != null ? [answer] : Object.values(answers ?? {});
    content = (
      <div className="flex flex-col gap-4 p-4">
        {words.map((text, index) => (
          <AnsweredQuestions key={index} answer={text} />
        ))}
        {decisions?.map((item) => (
          <Decided key={item.tool_call_id} decision={item} />
        ))}
      </div>
    );
  }
  return (
    <div
      role="group"
      aria-label={localize('com_ui_response_review_saved')}
      className="border-border-light bg-surface-secondary overflow-hidden rounded-lg border"
    >
      {content}
    </div>
  );
}

/** The decision about one call in words, with what was written along with it. */
function Decided({ decision }: { decision: ToolDecision }) {
  const localize = useLocalize();
  const words = decision.decision === 'respond' ? decision.responseText : decision.reason;
  return (
    <div className="text-sm">
      <p className="text-text-primary font-medium">{localize(DECIDED[decision.decision])}</p>
      {decision.scope === 'session' && (
        <p className="text-text-secondary mt-0.5">{localize('com_ui_approve_always_hint')}</p>
      )}
      {!!words && (
        <p className="border-border-medium text-text-primary mt-2 border-s-2 ps-3 wrap-anywhere whitespace-pre-wrap">
          {words}
        </p>
      )}
    </div>
  );
}

/** What tools ask, each under the name its server has in the chat, or what was answered. */
function ToolInputs({
  payload,
  actionId,
  answers,
}: {
  payload: Agents.ToolInputInterruptPayload;
  actionId: string;
  answers?: ResponseReviewDecision['inputs'];
}) {
  const { data: servers } = useMCPServersQuery();
  const { data: agent } = useGetAgentByIdQuery(payload.subagent?.agent_id);
  return payload.requests.map(({ tool_call_id: id, request }) => {
    const server = servers?.[request.server]?.title?.trim() || request.server;
    const form = { ...request, server };
    const answer =
      answers != null && Object.prototype.hasOwnProperty.call(answers, id)
        ? answers[id]
        : undefined;
    return answers ? (
      <AnsweredInputs key={id} server={server} inputs={[{ actionId, form, answer }]} />
    ) : (
      <ToolInputCard
        key={id}
        toolCallId={id}
        agent={agent?.name ?? undefined}
        inputs={[{ actionId, form }]}
      />
    );
  });
}

function Requests({ action }: { action: PendingAction }) {
  const { payload } = action;
  if (payload.type === 'ask_user_question') {
    return (
      <AskUserQuestion
        actionId={action.actionId}
        question={payload.question}
        questions={payload.questions}
      />
    );
  }
  if (payload.type === 'tool_input') {
    return <ToolInputs payload={payload} actionId={action.actionId} />;
  }
  return <Calls payload={payload} actionId={action.actionId} />;
}

/** The calls that wait for a decision, each with its controls or with what was decided. */
function Calls({
  payload,
  actionId,
  decisions,
}: {
  payload: Agents.ToolApprovalInterruptPayload;
  actionId: string;
  decisions?: ToolDecision[];
}) {
  const localize = useLocalize();
  const configs = new Map(payload.review_configs.map((config) => [config.tool_call_id, config]));
  if (
    !payload.action_requests.length ||
    payload.action_requests.some((request) => !configs.has(request.tool_call_id))
  ) {
    return <p role="alert">{localize('com_ui_response_review_disabled')}</p>;
  }
  const decided = new Map(decisions?.map((decision) => [decision.tool_call_id, decision]));
  /** A changed call is shown as it will run. */
  const previews = buildApprovalPreviews(
    payload.action_requests.map((request) => ({
      ...request,
      arguments: decided.get(request.tool_call_id)?.editedArguments ?? request.arguments,
    })),
  );
  const batch = payload.action_requests.length > 1;
  return (
    <div className="bg-surface-secondary rounded-theme-surface-lg flex flex-col gap-2 p-2">
      {payload.action_requests.map((request, index) => {
        const config = configs.get(request.tool_call_id);
        const decision = decided.get(request.tool_call_id);
        if (!config || (decisions && !decision)) return null;
        return (
          <ApprovalCard
            key={request.tool_call_id}
            actionId={actionId}
            toolCallId={request.tool_call_id}
            toolName={request.name}
            preview={previews[index]}
            localize={localize}
            index={batch ? index : undefined}
            decision={decision?.decision}
          >
            {decision ? (
              <Decided decision={decision} />
            ) : (
              <ToolApproval
                framed
                toolCallId={request.tool_call_id}
                args={request.arguments}
                approval={{ ...config, actionId, description: request.description }}
              />
            )}
          </ApprovalCard>
        );
      })}
    </div>
  );
}
