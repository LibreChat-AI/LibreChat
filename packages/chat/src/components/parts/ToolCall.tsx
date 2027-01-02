import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Button, useLanguage, TooltipAnchor } from '@librechat/client';
import {
  Constants,
  actionDelimiter,
  actionDomainSeparator,
  splitToolCallName,
  getPendingToolInput,
} from 'librechat-data-provider';
import type { Agents, PartMetadata, TAttachment } from 'librechat-data-provider';
import type { CSSProperties, ReactNode } from 'react';
import type { ToolInfo, ToolInfoMatcher } from '../partTypes';
import {
  LoneGroupContext,
  SoleToolContext,
  useToolExpansion,
  useToolContentRequest,
  GeneratedToolLabelContext,
  toolPanelSpacingClassName,
} from '../../react/parts/disclosure';
import {
  isError,
  imageVerdict,
  lostCallVerdict,
  firstErrorLine,
  hasRenderableOutput,
} from '../../core/parts/output';
import useLazyCollapseBody from '../../react/parts/useLazyCollapseBody';
import { resolveToolCallPhase } from '../../core/parts/toolCallPhase';
import { isToolCallPreparing } from '../../core/parts/preparation';
import { getToolDisplayLabel } from '../../core/parts/toolLabels';
import { useToolProgress } from '../../react/stream/progress';
import { describeProgress } from '../../core/parts/progress';
import { useToolCallIntent } from '../../react/parts/intent';
import { useToolInputs } from '../../react/parts/inputs';
import useProgress from '../../react/parts/useProgress';
import { hasToolParams } from '../../core/parts/params';
import { useToolPause } from '../../react/parts/pause';
import { useMessagePartsHost } from '../../react/host';
import ToolIcon, { getToolIconType } from './ToolIcon';
import useRowHandoff from '../../react/parts/handoff';
import useToolLabels from '../../react/parts/labels';
import { isDeclined } from '../../core/parts/inputs';
import useExpandCollapse from './useExpandCollapse';
import { useToolPreparation } from './preparation';
import { SeatContext } from '../../react/seats';
import { AttachmentGroup } from './Attachment';
import AnsweredInputs from './input/Answers';
import { useFailedReveal } from './reveal';
import ToolCallInfo from './ToolCallInfo';
import ProgressText from './ProgressText';
import { TOOL_ROW_CLASSES } from './rows';
import { ToolAuthWarning } from './auth';
import InputNote from './input/Note';
import { RowNote } from './rating';

const INFO_PANEL_CLASS = `${toolPanelSpacingClassName} border-border-light bg-surface-secondary rounded-theme-call overflow-hidden border`;

export type ToolCallProps = {
  initialProgress: number;
  clientToolCall?: true;
  isLast?: boolean;
  isSubmitting: boolean;
  toolCallId?: string;
  stepId?: string;
  name: string;
  /** For a call that somebody else's agent made. Shown in place of the name, which is then not
   *  read for a server, an action or a label, and the output is shown as the data it is. */
  title?: string;
  /** What the row says beside a title, also when the call failed. */
  subtitle?: string;
  /** A line of ours below the parameters and output. */
  note?: string;
  args: string | Record<string, unknown>;
  output?: string | null;
  /** What the tool asked the reader during the call. */
  inputs?: Agents.ToolInputRecord[];
  attachments?: TAttachment[];
  auth?: string;
  hideAttachments?: boolean;
  onExpand?: () => void;
  /** The reviewer rejected the call or answered in its place, so the output is not the tool's. */
  notRun?: boolean;
  runStepStatus?: PartMetadata['runStepStatus'];
  runStepDurationMs?: PartMetadata['runStepDurationMs'];
  toolPreparationStartedAt?: PartMetadata['toolPreparationStartedAt'];
  toolDispatchedAt?: PartMetadata['toolDispatchedAt'];
  toolPreparationDurationMs?: PartMetadata['toolPreparationDurationMs'];
  toolExecutionDurationMs?: PartMetadata['toolExecutionDurationMs'];
  /** Draws the expanded body in place of the parameters and output. */
  info?: ToolInfo;
  /** Finds such a body from the tool's name and server. `info` wins over it. */
  matchInfo?: ToolInfoMatcher;
};

export default function ToolCall({
  initialProgress = 0.1,
  clientToolCall,
  isLast = false,
  isSubmitting,
  toolCallId,
  stepId,
  name,
  title,
  subtitle: ownSubtitle,
  note,
  args: _args = '',
  output,
  inputs: asked,
  attachments,
  auth,
  hideAttachments = false,
  onExpand,
  notRun = false,
  runStepStatus,
  runStepDurationMs,
  toolPreparationStartedAt,
  toolDispatchedAt,
  toolPreparationDurationMs,
  toolExecutionDurationMs,
  info,
  matchInfo,
}: ToolCallProps): ReactNode {
  const host = useMessagePartsHost();
  const {
    localize,
    mcpServerNames,
    mcpIconUrl: iconUrlForServer,
    mcpServerTitle: titleForServer,
    bindMCPOAuth,
    bindActionOAuth,
    openUrl,
    logError,
    renderAttachments,
  } = host.useToolCallChrome();
  const { messageId } = host.useMessage();
  const language = useLanguage();
  const progress = useToolProgress(messageId, toolCallId ?? '');
  const inputs = useToolInputs(asked, toolCallId ?? '');
  const [oauthError, setOAuthError] = useState<string | null>(null);
  const [oauthBinding, setOAuthBinding] = useState<'pending' | 'bound' | 'failed'>('pending');

  const parsedAuthUrl = useMemo(() => {
    if (!auth) {
      return null;
    }
    try {
      return new URL(auth);
    } catch {
      return null;
    }
  }, [auth]);

  const { function_name, domain, isMCPToolCall, mcpServerName } = useMemo(() => {
    if (typeof name !== 'string') {
      return { function_name: '', domain: null, isMCPToolCall: false, mcpServerName: '' };
    }
    if (title != null || clientToolCall) {
      return {
        function_name: title ?? name,
        domain: null,
        isMCPToolCall: false,
        mcpServerName: '',
      };
    }
    if (name.includes(Constants.mcp_delimiter)) {
      const [func, server = ''] = splitToolCallName(name, mcpServerNames);
      const displayName = func === 'oauth' ? server : func;
      return {
        function_name: displayName || '',
        domain: server && (server.split(actionDomainSeparator).join('.') || null),
        isMCPToolCall: true,
        mcpServerName: server || '',
      };
    }

    if (parsedAuthUrl) {
      const redirectUri = parsedAuthUrl.searchParams.get('redirect_uri') || '';
      const mcpMatch = redirectUri.match(/\/api\/mcp\/([^/]+)\/oauth\/callback/);
      if (mcpMatch?.[1]) {
        return {
          function_name: mcpMatch[1],
          domain: null,
          isMCPToolCall: true,
          mcpServerName: mcpMatch[1],
        };
      }
    }

    const [func, _domain] = name.includes(actionDelimiter)
      ? name.split(actionDelimiter)
      : [name, ''];
    return {
      function_name: func || '',
      domain: _domain && (_domain.split(actionDomainSeparator).join('.') || null),
      isMCPToolCall: false,
      mcpServerName: '',
    };
  }, [name, title, clientToolCall, parsedAuthUrl, mcpServerNames]);

  const Info = useMemo(
    () =>
      info ?? matchInfo?.({ name, functionName: function_name ?? '', domain: domain || undefined }),
    [info, matchInfo, name, function_name, domain],
  );

  const findLabel = useToolLabels();
  const label = useMemo(
    () => (title == null && isMCPToolCall && !clientToolCall ? findLabel(name) : undefined),
    [title, isMCPToolCall, clientToolCall, findLabel, name],
  );
  const displayFunctionName = useMemo(
    () =>
      label?.name ??
      /** `function_name` has already had the MCP delimiter and server stripped
       *  above, so re-parsing it would classify an MCP function that happens to
       *  share a built-in's name (`read_file`, `set_memory`) as that native
       *  tool and show, and announce, an unrelated label. */
      (title != null || isMCPToolCall || clientToolCall
        ? function_name
        : getToolDisplayLabel(function_name, localize, mcpServerNames)),
    [label, function_name, title, isMCPToolCall, clientToolCall, localize, mcpServerNames],
  );
  const mcpIconUrl = isMCPToolCall ? iconUrlForServer(mcpServerName) : undefined;

  const actionId = useMemo(() => {
    if (isMCPToolCall || !parsedAuthUrl) {
      return '';
    }
    const redirectUri = parsedAuthUrl.searchParams.get('redirect_uri') || '';
    const match = redirectUri.match(/\/api\/actions\/([^/]+)\/oauth\/callback/);
    return match?.[1] || '';
  }, [parsedAuthUrl, isMCPToolCall]);

  /**
   * Sets the CSRF cookie the OAuth callback checks when the provider redirects back, or returns
   * null when this prompt has nothing to bind.
   */
  const bindOAuth = useCallback((): Promise<void> | null => {
    const bindsMCP = isMCPToolCall && mcpServerName.length > 0;
    if (!bindsMCP && !actionId) {
      return null;
    }
    return (async () => {
      if (bindsMCP) {
        await bindMCPOAuth(mcpServerName);
      } else {
        await bindActionOAuth(actionId);
      }
    })();
  }, [isMCPToolCall, mcpServerName, actionId, bindMCPOAuth, bindActionOAuth]);

  const hasError =
    !notRun && ((typeof output === 'string' && isError(output)) || runStepStatus === 'failed');
  /**
   * The step's own terminal status wins when the run emitted one. The
   * `isSubmitting` heuristic below it is a whole-message inference: it cannot
   * tell which step actually stopped, so it holds every unfinished call in a
   * running state until the entire response ends and then flips them all to
   * cancelled at once. Retained as the fallback for messages saved before
   * `on_run_step_closed` and for endpoints that do not emit it.
   *
   * The status is authoritative on its own terms, deliberately not gated on
   * `hasError`, so output parsing cannot demote a stopped step back into an
   * in-flight state.
   */
  const clientToolPending = clientToolCall === true && output == null;
  const isClosed = runStepStatus != null || clientToolPending;

  const args = useMemo(() => {
    if (typeof _args === 'string') {
      return _args;
    }
    try {
      return JSON.stringify(_args, null, 2);
    } catch (e) {
      logError(
        'client/src/components/Chat/Messages/Content/ToolCall.tsx - Failed to stringify args',
        e,
      );
      return '';
    }
  }, [_args, logError]) as string | undefined;

  const hasInfo = useMemo(
    () =>
      (args?.length ?? 0) > 0 ||
      (output?.length ?? 0) > 0 ||
      note != null ||
      inputs?.some(({ answer }) => answer != null) === true,
    [args, output, note, inputs],
  );
  /** The preference opens a card once it has output; a sole call opens on
   *  its arguments too, so a call that returned nothing still shows them. */
  const soleTool = useContext(SoleToolContext) === true;
  const authDomain = useMemo(() => {
    return parsedAuthUrl?.hostname ?? '';
  }, [parsedAuthUrl]);
  const mcpServerDisplayName = useMemo(() => {
    if (!isMCPToolCall || !mcpServerName) {
      return '';
    }
    const titled = titleForServer?.(mcpServerName)?.trim();
    if (titled) {
      return titled;
    }
    let decoded = mcpServerName;
    try {
      decoded = decodeURIComponent(mcpServerName);
    } catch {
      // Keep the raw segment when malformed percent-encoding appears.
    }
    if (decoded !== mcpServerName) {
      return titleForServer?.(decoded)?.trim() || decoded;
    }
    return mcpServerName;
  }, [isMCPToolCall, mcpServerName, titleForServer]);
  const signInTarget = mcpServerDisplayName || authDomain;

  /**
   * Both halves are load-bearing: passing 1 in stops `useProgress` scheduling
   * its 200ms interval, and masking the result makes the terminal value
   * observable on the same render rather than after the hook settles.
   */
  const rawProgress = useProgress(isClosed ? 1 : initialProgress);
  /**
   * One resolution, read by the label, the live region, the icon and the
   * shimmer alike. It also unifies two inputs that had drifted apart: the
   * cancellation inference read `initialProgress` while the label read the
   * animated `rawProgress`.
   */
  const pause = useToolPause();
  const phase = resolveToolCallPhase({
    waiting: pause != null,
    runStepStatus,
    clientToolPending,
    displayProgress: rawProgress,
    reportedProgress: initialProgress,
    isSubmitting,
    hasError,
  });
  const showOAuth = Boolean(auth) && phase === 'running';
  const question =
    phase === 'running' ? getPendingToolInput({ inputs, output })?.form.questions[0] : undefined;
  let waitingText = '';
  if (question) {
    waitingText = localize(
      question.kind === 'link' ? 'com_ui_tool_input_waiting' : 'com_ui_tool_input_waiting_answer',
    );
  }
  const lastInput = inputs?.[inputs.length - 1];
  const declined = phase !== 'running' && lastInput != null && isDeclined(lastInput);
  const progressText =
    phase === 'running' && !question ? describeProgress(progress, localize, language) : '';
  const canOpen = hasInfo || progressText !== '';

  const [expandedInfo, setShowInfo, closed] = useToolExpansion(
    soleTool ? hasInfo : (output?.length ?? 0) > 0,
    phase === 'failed',
  );
  /** A generated title can replace even a named MCP or action row. */
  const generatedLabel = useContext(GeneratedToolLabelContext);
  const intent = useToolCallIntent(title == null ? _args : undefined);
  const isActionCall = domain != null && domain !== '';
  const loneGroup = useContext(LoneGroupContext);
  /** The cheap, identity and phase checks run first: a streaming call re-renders
   *  on every argument delta, and the panel check parses its payload. */
  const bare =
    !closed &&
    title == null &&
    (phase === 'completed' || (generatedLabel && phase === 'failed')) &&
    (generatedLabel ||
      ((soleTool || loneGroup) && !isMCPToolCall && !isActionCall && intent == null)) &&
    hasInfo &&
    (hasToolParams(args) || hasRenderableOutput(output));
  /** The request that waits for this call, which its row opens and closes (`useToolCallState`). */
  const seat = useContext(SeatContext);
  const showInfo = seat == null ? bare || expandedInfo : seat.open;
  /** A bare panel is open without the reader expanding it, so it asks for the stored part too. */
  useToolContentRequest(bare);
  const { style: expandStyle, ref: expandRef } = useExpandCollapse(seat == null && showInfo);
  const rowRef = useRowHandoff(bare);
  const revealBareFailure = useCallback(
    (claimFocus: () => boolean) => {
      if (!claimFocus()) return;
      const panel = expandRef.current;
      if (panel == null) return;
      panel.setAttribute('tabindex', '-1');
      panel.focus({ preventScroll: true });
    },
    [expandRef],
  );
  useFailedReveal(bare && phase === 'failed', revealBareFailure);

  const { shouldRenderBody, mountBody, handleTransitionEnd } = useLazyCollapseBody(
    seat == null && showInfo,
  );

  /**
   * Binds when the sign-in prompt appears instead of on tap, so the tap opens the provider
   * synchronously: an iOS home-screen app drops a tab opened after an awaited request. The button
   * stays disabled until the bind lands, so the provider cannot redirect back before its cookie.
   */
  useEffect(() => {
    if (!showOAuth) {
      return;
    }
    const binding = bindOAuth();
    if (binding == null) {
      setOAuthBinding('bound');
      return;
    }
    let active = true;
    setOAuthBinding('pending');
    binding.then(
      () => {
        if (active) {
          setOAuthBinding('bound');
        }
      },
      (error: unknown) => {
        logError('Failed to bind OAuth CSRF cookie', error);
        if (active) {
          setOAuthBinding('failed');
        }
      },
    );
    return () => {
      active = false;
    };
  }, [showOAuth, auth, bindOAuth, logError]);

  const handleOAuthClick = useCallback(() => {
    if (!auth || oauthBinding === 'pending') {
      return;
    }
    if (oauthBinding === 'bound') {
      setOAuthError(null);
      openUrl(auth);
      /**
       * Live prompts share one CSRF cookie per callback path, so the last prompt to bind owns it.
       * The tapped prompt claims it again after opening; the provider cannot redirect back before
       * the user signs in, and the session cookie from the earlier bind covers a faster callback.
       */
      bindOAuth()?.catch((error: unknown) => {
        logError('Failed to bind OAuth CSRF cookie', error);
      });
      return;
    }
    setOAuthError(localize('com_ui_oauth_error_generic'));
    setOAuthBinding('pending');
    (bindOAuth() ?? Promise.resolve()).then(
      () => {
        setOAuthBinding('bound');
        setOAuthError(null);
      },
      (error: unknown) => {
        logError('Failed to bind OAuth CSRF cookie', error);
        setOAuthBinding('failed');
      },
    );
  }, [auth, oauthBinding, bindOAuth, localize, openUrl, logError]);

  const handleToggleInfo = useCallback(() => {
    if (seat != null) {
      seat.toggle();
      return;
    }
    mountBody();
    if (!showInfo) {
      onExpand?.();
    }
    setShowInfo(!showInfo);
  }, [mountBody, onExpand, seat, setShowInfo, showInfo]);

  /** A failed row spends its subtitle on the error's first line: what went
   *  wrong is the fact the reader needs from that slot, ahead of which server
   *  the call went through. */
  const verdict = imageVerdict(output, localize);
  const subtitle = useMemo(() => {
    if (title != null) {
      return ownSubtitle;
    }
    if (waitingText !== '') {
      return waitingText;
    }
    if (declined) {
      return localize('com_ui_tool_input_declined');
    }
    const errorLine =
      phase === 'failed' ? (lostCallVerdict(output, localize) ?? firstErrorLine(output)) : '';
    if (errorLine.length > 0) {
      return errorLine;
    }
    if (isMCPToolCall && mcpServerName) {
      return localize('com_ui_via_server', { 0: mcpServerName });
    }
    if (domain && domain.length !== Constants.ENCODED_DOMAIN_LENGTH) {
      return localize('com_ui_via_server', { 0: domain });
    }
    return undefined;
  }, [
    phase,
    output,
    title,
    ownSubtitle,
    isMCPToolCall,
    mcpServerName,
    domain,
    localize,
    waitingText,
    declined,
  ]);

  /** Model-authored live label, streamed as the first args key (injected by
   *  the `tool_intents` capability); persists as the settled label.
   *  Completion is a UI state, not a tense change. */
  const preparationText = useToolPreparation();
  const preparing = useMemo(
    () =>
      title == null &&
      isToolCallPreparing({
        args: _args,
        output,
        progress: initialProgress,
        toolPreparationStartedAt,
        toolDispatchedAt,
        runStepStatus,
      }),
    [
      title,
      _args,
      output,
      initialProgress,
      toolPreparationStartedAt,
      toolDispatchedAt,
      runStepStatus,
    ],
  );
  const subject = intent ?? displayFunctionName;
  const runningText =
    label?.running ??
    (displayFunctionName
      ? localize('com_ui_running_var', { 0: displayFunctionName })
      : localize('com_ui_running_action'));
  let inProgressText = intent ?? runningText;
  if (phase === 'waiting') {
    inProgressText = subject;
  } else if (toolDispatchedAt != null) {
    inProgressText = label ? inProgressText : localize('com_ui_tool_calling', { 0: subject });
  } else if (preparing) {
    inProgressText =
      preparationText ??
      (displayFunctionName
        ? localize('com_ui_tool_preparing', { 0: displayFunctionName })
        : localize('com_ui_preparing_action'));
  }

  const getFinishedText = () => {
    if (phase === 'cancelled') {
      return localize('com_ui_cancelled');
    }
    /**
     * Announced before the completion strings below: a terminal step that
     * errored must not reach the live region as "completed", which would tell
     * a screen-reader user the opposite of what the card shows.
     */
    if (phase === 'failed') {
      /** The subject is the work the call named for itself, as on the live
       *  header and the collapsed card's peek, so the same failure reads the
       *  same wherever it is summarized. */
      const failedSubject = intent ?? displayFunctionName;
      return failedSubject
        ? localize('com_ui_failed_subject', { 0: failedSubject })
        : localize('com_ui_failed');
    }
    if (notRun && phase === 'completed') {
      return localize('com_ui_not_run_subject', { 0: subject || localize('com_ui_tool_call') });
    }
    if (phase === 'delegated') {
      return localize('com_ui_client_tool_requested', { 0: displayFunctionName });
    }
    if (intent != null) {
      return intent;
    }
    /** Nothing says that it ran: a remote agent can report a call that still waits for approval. */
    if (title != null && output == null) {
      return title;
    }
    if (label) {
      return label.completed;
    }
    if (isMCPToolCall === true) {
      return localize('com_ui_completed_function', { 0: displayFunctionName });
    }
    if (domain != null && domain && domain.length !== Constants.ENCODED_DOMAIN_LENGTH) {
      return localize('com_ui_completed_action', { 0: domain });
    }
    return localize('com_ui_completed_function', { 0: displayFunctionName });
  };

  /** A failed row says so once, in its own suffix: the label only names the work.
   *  The live region has no suffix, so it keeps the sentence that says it failed. */
  const finishedText =
    phase === 'failed' ? subject || localize('com_ui_tool_call') : getFinishedText();

  if (!isLast && (!function_name || function_name.length === 0) && !output) {
    return null;
  }

  return (
    <>
      {/* The live region gets a STABLE in-progress value: the streaming
          intent grows on every delta, and an atomic polite region would
          re-announce the whole sentence each time. The settled intent is
          announced once via getFinishedText. */}
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {(() => {
          if (pause) {
            return `${displayFunctionName}: ${pause}`;
          }
          if (phase === 'running') {
            if (question) {
              return `${displayFunctionName}: ${waitingText}`;
            }
            if (toolDispatchedAt != null) {
              return label?.running ?? localize('com_ui_tool_calling', { 0: displayFunctionName });
            }
            if (preparing) {
              return inProgressText;
            }
            return runningText;
          }
          return getFinishedText();
        })()}
      </span>
      {!bare && (
        <div
          className={TOOL_ROW_CLASSES}
          ref={rowRef}
          data-testid="tool-call"
          data-tool-call-id={toolCallId}
          data-task-tool-call={toolCallId}
          data-task-step={stepId}
        >
          <ProgressText
            phase={phase}
            onClick={handleToggleInfo}
            inProgressText={inProgressText}
            authText={
              phase === 'running' && authDomain.length > 0
                ? localize('com_ui_requires_auth')
                : undefined
            }
            finishedText={finishedText}
            subtitle={verdict ? undefined : progressText || subtitle}
            verdict={verdict}
            durationMs={runStepDurationMs}
            toolPreparationDurationMs={toolPreparationDurationMs}
            toolExecutionDurationMs={toolExecutionDurationMs}
            phaseStartAt={toolDispatchedAt ?? toolPreparationStartedAt}
            phaseStepId={stepId}
            icon={
              <ToolIcon
                type={getToolIconType(title != null || clientToolCall ? '' : name)}
                iconUrl={mcpIconUrl}
                isAnimating={phase === 'running'}
              />
            }
            hasInput={canOpen}
            isExpanded={showInfo}
          />
        </div>
      )}
      <RowNote open={showInfo && phase === 'completed'} />
      <div
        className="tool-call-expand"
        style={
          {
            '--tool-expand-rows': expandStyle.gridTemplateRows,
            '--tool-expand-opacity': expandStyle.opacity,
            '--tool-expand-transition': expandStyle.transition,
          } as CSSProperties
        }
        onTransitionEnd={handleTransitionEnd}
        data-tool-call-output-id={toolCallId}
      >
        <div className="min-h-0 overflow-hidden" ref={expandRef}>
          {canOpen && shouldRenderBody && (
            <div className={INFO_PANEL_CLASS}>
              {/* The row cuts a long text off. Here it is whole. */}
              {progressText && (
                <p className="text-text-primary px-3 pt-3 text-xs break-words">{progressText}</p>
              )}
              {inputs && <AnsweredInputs inputs={inputs} server={mcpServerDisplayName} />}
              {Info ? (
                <Info
                  name={name}
                  args={args ?? ''}
                  output={output}
                  functionName={function_name}
                  domain={domain || undefined}
                  failed={phase === 'failed'}
                />
              ) : (
                <ToolCallInfo
                  input={args ?? ''}
                  output={output}
                  variant={title != null ? 'data' : 'default'}
                />
              )}
              {note && <p className="text-text-secondary px-3 pb-3 text-xs">{note}</p>}
            </div>
          )}
        </div>
      </div>
      {declined && (
        <InputNote>
          {localize('com_ui_tool_input_declined_server', { 0: mcpServerDisplayName })}
        </InputNote>
      )}
      {showOAuth && (
        <div className="flex w-full flex-col gap-2.5">
          <div className="mt-2 mb-1">
            <TooltipAnchor
              description={authDomain}
              side="top"
              enabled={Boolean(
                mcpServerDisplayName && authDomain && authDomain !== mcpServerDisplayName,
              )}
              render={
                <Button
                  variant="default"
                  rel="noopener noreferrer"
                  className="h-auto min-h-10 max-w-full text-start whitespace-normal"
                  disabled={oauthBinding === 'pending'}
                  aria-busy={oauthBinding === 'pending'}
                  onClick={handleOAuthClick}
                >
                  {localize('com_ui_sign_in_to_domain', { 0: signInTarget })}
                </Button>
              }
            />
          </div>
          {oauthError && (
            <p role="alert" className="text-text-destructive text-sm">
              {oauthError}
            </p>
          )}
          <ToolAuthWarning />
        </div>
      )}
      {!hideAttachments &&
        attachments != null &&
        attachments.length > 0 &&
        (renderAttachments ? (
          renderAttachments(attachments)
        ) : (
          <AttachmentGroup attachments={attachments} />
        ))}
    </>
  );
}
