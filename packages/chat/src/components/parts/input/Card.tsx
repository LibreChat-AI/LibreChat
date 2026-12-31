import { useId, useRef, useState } from 'react';
import { ExternalLink, FormInput, Globe } from 'lucide-react';
import { Button, Spinner, useLocalize } from '@librechat/client';
import type { Agents, ToolInputIssue, ToolInputQuestion } from 'librechat-data-provider';
import type { FormEvent, ReactNode } from 'react';
import type { ApprovalResumeHost } from '../../../react/approval';
import { describePage, own, readForm, wasVisited } from '../../../core/parts/inputs';
import { useQuestionDraft, useToolInputRefusal } from '../../../react/parts/inputs';
import { useAskSubmitStatus, useResumeSubmit } from '../../approval/context';
import useArrivalFocus, { isFocusIdle } from '../../../react/parts/arrival';
import { getSubmitFailure } from '../../../react/parts/ask';
import { useMessagePartsHost } from '../../../react/host';
import { useFinding } from '../../errors/finding';
import { Answers } from './Answers';
import Fields from './Fields';
import Note from './Note';

/** Questions whose card has had its arrival. One that remounts does not take the focus again. */
const arrived = new Set<string>();

const FIRST_CONTROL = 'input, button[role="combobox"], button[role="checkbox"]';
const FIRST_INVALID = '[aria-invalid="true"]';

function Page({ url }: { url: string }): ReactNode {
  const localize = useLocalize();
  const { host, foreign } = describePage(url);
  return (
    <div className="border-border-medium bg-surface-primary mx-3 mt-3 rounded-lg border px-3 py-2">
      <p className="text-text-primary text-sm font-medium wrap-anywhere">{host}</p>
      <p className="text-text-secondary mt-0.5 font-mono text-xs wrap-anywhere">{url}</p>
      {foreign && (
        <p className="text-text-warning mt-1 text-xs">{localize('com_ui_tool_input_foreign')}</p>
      )}
    </div>
  );
}

/** One question of a tool, with everything the reader needs to answer or refuse it. */
function Question({
  actionId,
  toolCallId,
  question,
  server,
  agent,
  visited,
  resumeHost,
}: {
  actionId: string;
  toolCallId: string;
  question: ToolInputQuestion;
  server: string;
  /** The subagent whose tool asks. */
  agent?: string;
  /** The reader was on this page before, and the tool still waits. */
  visited: boolean;
  resumeHost: ApprovalResumeHost | null;
}): ReactNode {
  const localize = useLocalize();
  const { openUrl } = useMessagePartsHost().useToolCallChrome();
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const [issues, setIssues] = useState<Record<string, ToolInputIssue | undefined>>({});
  const [draft, update] = useQuestionDraft(actionId, toolCallId, question.key);
  const { canAnswerTools, submitToolInputs } = useResumeSubmit(resumeHost);
  const status = useAskSubmitStatus().getAskStatus(actionId);
  const finding = useFinding(useToolInputRefusal(actionId));
  const failure = getSubmitFailure(
    status,
    finding ? 'com_ui_tool_input_refused' : 'com_ui_tool_input_error',
  );
  const sending = status === 'submitting' || status === 'submitted';
  const { reply } = draft;
  const page = question.kind === 'link' ? describePage(question.url).host : '';
  const opened = visited || draft.opened === true;

  const arrivalKey = `${actionId}\n${toolCallId}\n${question.key}`;
  useArrivalFocus(canAnswerTools && question.kind === 'form' && !reply, formRef, () => {
    const form = formRef.current;
    if (!form || arrived.has(arrivalKey)) return;
    arrived.add(arrivalKey);
    if (isFocusIdle(form)) {
      form.querySelector<HTMLElement>(FIRST_CONTROL)?.focus({ preventScroll: true });
    }
  });

  const answer = (next: NonNullable<typeof reply>) => {
    update({ reply: next });
    submitToolInputs(actionId);
  };

  const send = (event: FormEvent) => {
    event.preventDefault();
    if (sending || !canAnswerTools || question.kind !== 'form') return;
    const read = readForm(question, draft.values ?? {});
    if ('reply' in read) {
      setIssues({});
      answer(read.reply);
      return;
    }
    setIssues(read.issues);
    requestAnimationFrame(() =>
      formRef.current?.querySelector<HTMLElement>(FIRST_INVALID)?.focus(),
    );
  };

  const open = () => {
    if (question.kind !== 'link') return;
    openUrl(question.url);
    update({ opened: true });
  };

  let note = localize('com_ui_tool_input_note', { 0: server });
  if (!canAnswerTools) note = localize('com_ui_tool_input_owner');
  else if (reply && sending) note = localize('com_ui_tool_input_sending', { 0: server });
  else if (reply) note = localize('com_ui_tool_input_others');
  else if (visited) note = localize('com_ui_tool_input_link_waits', { 0: server, 1: page });
  else if (opened) note = localize('com_ui_tool_input_link_finish', { 0: page });
  else if (question.kind === 'link') note = localize('com_ui_tool_input_link_note');

  let controls: ReactNode = null;
  if (reply && sending) {
    controls = <Spinner className="size-4" />;
  } else if (reply && canAnswerTools) {
    controls = (
      <Button
        type="button"
        size="compact"
        variant="outline-tray"
        onClick={() => update({ reply: undefined })}
      >
        {localize('com_ui_tool_input_change')}
      </Button>
    );
  } else if (canAnswerTools) {
    controls = (
      <>
        <Button
          type="button"
          size="compact"
          variant="outline-tray"
          onClick={() => answer({ action: 'decline' })}
        >
          {localize('com_ui_tool_input_decline')}
        </Button>
        {question.kind === 'form' && (
          <Button type="submit" size="compact" variant="submit">
            {localize('com_ui_tool_input_send')}
          </Button>
        )}
        {question.kind === 'link' && !opened && (
          <Button type="button" size="compact" variant="submit" onClick={open}>
            {localize('com_ui_tool_input_open')}
            <ExternalLink className="ms-1 size-3.5" aria-hidden="true" />
          </Button>
        )}
        {question.kind === 'link' && opened && (
          <>
            <Button type="button" size="compact" variant="outline-tray" onClick={open}>
              {localize('com_ui_tool_input_open_again')}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="submit"
              onClick={() => answer({ action: 'accept' })}
            >
              {localize('com_ui_tool_input_finished')}
            </Button>
          </>
        )}
      </>
    );
  }

  const Icon = question.kind === 'form' ? FormInput : Globe;
  return (
    <form
      ref={formRef}
      noValidate
      onSubmit={send}
      aria-labelledby={`${id}server ${id}message`}
      className="border-border-light bg-surface-secondary rounded-theme-call @container my-2 w-full max-w-2xl border"
      data-testid="tool-input"
      data-tool-call-id={toolCallId}
    >
      <div className="flex items-start gap-3 px-3 pt-3">
        <span className="bg-surface-tertiary text-text-secondary flex size-8 shrink-0 items-center justify-center rounded-sm">
          <Icon className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p
            id={`${id}server`}
            className="text-text-secondary mb-0.5 text-xs font-medium wrap-anywhere"
          >
            {agent
              ? localize('com_ui_tool_input_asking_agent', { 0: agent, 1: server })
              : localize('com_ui_tool_input_asking', { 0: server })}
          </p>
          <p
            id={`${id}message`}
            className="text-text-primary text-sm font-medium wrap-anywhere whitespace-pre-wrap"
          >
            {question.message}
          </p>
        </div>
      </div>
      {reply && <Answers question={question} reply={reply} />}
      {!reply && question.kind === 'form' && canAnswerTools && (
        <Fields
          question={question}
          values={draft.values ?? {}}
          issues={issues}
          disabled={sending}
          onChange={(name, value) => {
            update({ values: { ...draft.values, [name]: value } });
            if (own(issues, name)) setIssues({ ...issues, [name]: undefined });
          }}
        />
      )}
      {!reply && question.kind === 'link' && <Page url={question.url} />}
      {failure && (
        <p role="alert" className="text-text-destructive px-3 pt-3 text-xs">
          {localize(failure)}
          {finding && status === 'error' && ` ${finding}`}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 p-3">
        <p className="text-text-secondary me-auto min-w-0 text-xs wrap-anywhere" role="status">
          {note}
        </p>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">{controls}</div>
      </div>
    </form>
  );
}

/** What a tool asks the reader while its call waits: a form to fill in, or a page to visit. */
export default function ToolInputCard({
  inputs,
  toolCallId,
  agent,
  resumeHost = null,
}: {
  /** The questions of the call so far. The last one is open. */
  inputs: readonly Agents.ToolInputRecord[];
  toolCallId: string;
  /** The subagent whose tool asks. */
  agent?: string;
  resumeHost?: ApprovalResumeHost | null;
}): ReactNode {
  const localize = useLocalize();
  const { getAskStatus } = useAskSubmitStatus();
  const { mcpServerTitle } = useMessagePartsHost().useToolCallChrome();
  const { actionId, form } = inputs[inputs.length - 1];
  const server = mcpServerTitle?.(form.server)?.trim() || form.server;
  if (getAskStatus(actionId) === 'expired') {
    return <Note>{localize('com_ui_tool_input_expired', { 0: server })}</Note>;
  }
  return form.questions.map((question) => (
    <Question
      key={`${actionId}\n${question.key}`}
      actionId={actionId}
      toolCallId={toolCallId}
      question={question}
      server={server}
      agent={agent}
      visited={question.kind === 'link' && wasVisited(inputs, question.url)}
      resumeHost={resumeHost}
    />
  ));
}
