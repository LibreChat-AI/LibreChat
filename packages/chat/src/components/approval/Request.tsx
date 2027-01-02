import { useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react';
import { ChevronDown, TriangleAlert } from 'lucide-react';
import { cn, Button, TooltipAnchor, TextareaAutosize, useLocalize } from '@librechat/client';
import type { KeyboardEvent, ReactElement, ReactNode, RefObject } from 'react';
import type { TranslationKeys } from '@librechat/client';
import type { Agents } from 'librechat-data-provider';
import type { ApprovalPreview } from '../../core/parts/approval';
import type { ApprovalReviewCopy } from './Card';
import type { Unavailable } from './useDecision';
import type { Review } from './reviews';
import {
  revealHidden,
  hiddenCharacters,
  buildApprovalPreview,
  approvalDescriptionKey,
} from '../../core/parts/approval';
import { toolAndConnection } from '../../core/parts/toolLabels';
import { getToolCallIntent } from '../../react/parts/intent';
import { PLACED, useFit, useMoveHint } from '../travel';
import { isAnswerable, requestProps } from './reviews';
import { ApprovalBody, previewTitle } from './Card';
import { isCancelKey } from '../../core/shortcuts';
import More, { useMore } from '../composer/More';
import EditField, { Hidden } from './EditField';
import { useApprovalContext } from './context';
import useDecision from './useDecision';
import { readObject } from './args';
import useFieldKeys from './keys';
import Actions from './Actions';

const UNAVAILABLE: Record<NonNullable<Unavailable>, TranslationKeys> = {
  connection: 'com_ui_tool_approval_connection_unavailable',
  disabled: 'com_ui_tool_approval_remember_disabled',
  storage: 'com_ui_tool_approval_storage_unavailable',
  background: 'com_ui_tool_approval_background_unavailable',
};

/** A call's own sentence is its title already, so its arguments need not say it again. */
function withoutTitle(preview: ApprovalPreview, said: string | undefined): ApprovalPreview {
  if (preview.kind !== 'generic' || said == null) return preview;
  const args = readObject(preview.body);
  if (args?.intent !== said) return preview;
  const { intent: _, ...rest } = args;
  const body = Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : '';
  return { ...preview, body };
}

/** The title of a waiting call: the agent's own words, or what kind of call it is. */
export const requestTitle = ({ request, preview }: Review, localize: ApprovalReviewCopy): string =>
  revealHidden(getToolCallIntent(request.arguments) ?? '') || previewTitle(preview, localize);

/** What a call touches, which the agent's own words in the title do not have to say: the exact file,
 *  or the tool with its connection. A command says it itself. */
function touched({ kind, target, toolName }: ApprovalPreview): string | undefined {
  if (kind === 'command') return undefined;
  return kind === 'generic' ? toolAndConnection(toolName) : (target ?? toolName);
}

/** The request as it goes out: a changed call shows what it was changed to. */
function asSent(review: Review, decided: Agents.ToolApprovalResolution | undefined): Review {
  if (decided?.decision !== 'edit') return review;
  const request = { ...review.request, arguments: decided.editedArguments ?? {} };
  return { ...review, request, preview: buildApprovalPreview(request, Infinity) };
}

/** Above the message field, inside the call it asks for, or as one box with the message field, which
 *  then writes its answer. */
export type RequestPlace = 'field' | 'chat' | 'joined';

type RequestProps = {
  action?: ReactNode;
  actionId: string;
  review: Review;
  /** Its number among several. A single call has a card of its own instead. */
  index?: number;
  place: RequestPlace;
  /** Moves the card to its other place. Absent where it has only one. */
  onMove?: () => void;
  /** Lets the message field write the answer. Without it the card has a field of its own. */
  onRespond?: () => void;
  /** Gives the message field back. */
  onBack?: () => void;
  /** Why the answer did not get through. */
  failure?: string;
  failedReply?: string;
  /** Sends all the answers of the stop again. It stands where the failure is told. */
  retry?: ReactNode;
  /** Stands under the buttons, where no other card says it. */
  note?: string;
  localize: ApprovalReviewCopy;
};

/** Moves the card to its other place, and points there. It turns along with the card. */
function MoveArrow({ place, onMove }: Pick<RequestProps, 'place' | 'onMove'>): ReactElement {
  const localize = useLocalize();
  const hint = useMoveHint();
  const label = localize(place === 'chat' ? 'com_ui_approval_to_field' : 'com_ui_approval_to_chat');
  return (
    <TooltipAnchor
      {...hint}
      description={label}
      side="top"
      render={
        <Button
          variant="quiet"
          size="icon-touch"
          aria-label={label}
          data-request-arrow=""
          onClick={onMove}
        >
          <ChevronDown data-request-part="arrow" className="size-4" aria-hidden="true" />
        </Button>
      }
    />
  );
}

/** Three lines of a command: what is left of it at least, however little room the card has. */
const LEAST_REM = 3.75;

/**
 * The sizes the card counts with on its way (`style.css`): how tall its title is, how wide the
 * corner is, how much of the call stays in view, and how long the lines of a command are in each of
 * its places. A card that is moving must not supply them itself.
 */
function useSizes(root: RefObject<HTMLElement>, stage: string): void {
  useLayoutEffect(() => {
    const card = root.current;
    const part = (name: string) =>
      card?.querySelector<HTMLElement>(`[data-request-part="${name}"]`);
    const [words, corner, call] = [part('words'), part('corner'), part('call')];
    if (card == null || words == null || corner == null) return undefined;
    const measure = () => {
      if (card.closest('[data-travel-layer]') != null) return;
      const isSeated = card.closest('[data-seat]') != null;
      const lines = card.querySelector('pre')?.getBoundingClientRect().width ?? 0;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const above = part('touched')?.offsetHeight ?? 0;
      const sizes = {
        /* In the narrower call the hidden title can break into more lines than it has outside. */
        '--title': isSeated ? 0 : words.offsetHeight,
        '--corner': corner.offsetWidth,
        [isSeated ? '--call-lines' : '--field-lines']: lines,
        '--least': call == null ? 0 : above + Math.min(call.offsetHeight, LEAST_REM * rem),
      };
      Object.entries(sizes).forEach(([name, size]) => {
        if (size > 0) card.style.setProperty(name, `${size}px`);
      });
    };
    measure();
    document.addEventListener(PLACED, measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(words);
    observer?.observe(corner);
    if (call != null) observer?.observe(call);
    return () => {
      document.removeEventListener(PLACED, measure);
      observer?.disconnect();
    };
  }, [root, stage]);
}

/**
 * What a waiting call does, the call itself, and what stands under it. It has one look for both of
 * its places, and what differs follows from one number, `--go` in `style.css`: 0 above the message
 * field, where its title says what it is about, and 1 inside the call, whose row says that already.
 */
function Frame({
  review,
  index,
  action,
  place,
  onMove,
  onBack,
  localize,
  root,
  edit,
  onEscape,
  failure,
  failedReply,
  retry,
  children,
}: Omit<RequestProps, 'actionId' | 'note' | 'onRespond'> & {
  root?: RefObject<HTMLDivElement>;
  /** Stands in for the call while it is changed. */
  edit?: ReactNode;
  /** The nearer way out than to the card's other place. */
  onEscape?: () => void;
  children: ReactNode;
}): ReactElement {
  const { request, preview } = review;
  const titleId = `approval-${request.tool_call_id}`;
  const own = useRef<HTMLDivElement>(null);
  const card = root ?? own;
  const said = getToolCallIntent(request.arguments) || undefined;
  const shown = useMemo(() => withoutTitle(preview, said), [preview, said]);
  const target = said == null ? undefined : touched(preview);
  const hidden = useMemo(
    () => [...new Set([...(preview.hidden ?? []), ...hiddenCharacters(said ?? '')])],
    [preview, said],
  );
  const descriptionKey =
    preview.skill == null ? approvalDescriptionKey(preview.description) : undefined;
  const description = descriptionKey != null ? localize(descriptionKey) : preview.description;
  const single = index == null;
  const Heading = single ? 'h2' : 'h3';
  useSizes(card, edit == null ? 'read' : 'edit');
  const scroller = useRef<HTMLDivElement>(null);
  useMore(scroller);
  const onKeyDown = (event: KeyboardEvent) => {
    const leave = onEscape ?? { field: onMove, joined: onBack, chat: undefined }[place];
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (leave == null || composing || !isCancelKey(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    leave();
  };
  return (
    // Escape comes up from the controls inside; the group itself is never focused.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      ref={card}
      role="group"
      aria-labelledby={titleId}
      onKeyDown={onKeyDown}
      data-request={single ? 'card' : 'row'}
      data-testid="tool-request"
      className="relative flex min-h-0 flex-col"
    >
      <span
        data-request-part="frame"
        className="border-border-light bg-surface-primary-alt border"
        aria-hidden="true"
      >
        <span
          data-request-part="ground"
          className="border-border-light bg-surface-secondary border shadow-xs"
        />
      </span>
      <div ref={scroller} data-request-part="scroll" className="flex min-h-0 flex-col">
        <div data-request-part="title">
          <div data-request-part="words" className="pt-1">
            <Heading id={titleId} className="text-text-primary text-sm font-medium wrap-anywhere">
              {!single && (
                <span className="text-text-secondary font-normal tabular-nums">{`${index + 1}. `}</span>
              )}
              {requestTitle(review, localize)}
            </Heading>
            {!!description && (
              <p className="text-text-secondary text-sm wrap-anywhere">
                <bdi>{description}</bdi>
              </p>
            )}
          </div>
        </div>
        <div data-request-part="corner" className="touch:gap-4 flex items-center gap-1">
          {action != null && (
            <span data-request-part="action" className="relative z-1 flex empty:hidden">
              {action}
            </span>
          )}
          {onMove != null && (
            <span
              data-request-part="toggle"
              className="flex"
              {...(place === 'joined' && { inert: '', 'aria-hidden': true })}
            >
              <MoveArrow place={place} onMove={onMove} />
            </span>
          )}
        </div>
        <div
          data-request-part="body"
          className={cn('relative flex flex-col', edit != null && 'shrink-0')}
        >
          {target != null && (
            <p
              data-request-part="touched"
              dir="ltr"
              className="text-text-primary shrink-0 pb-1 text-start font-mono text-xs leading-5 wrap-anywhere"
            >
              {target}
            </p>
          )}
          {edit ?? (
            <More text className="max-h-52 min-h-0">
              <div data-request-part="call">
                <ApprovalBody preview={shown} localize={localize} bare />
              </div>
            </More>
          )}
        </div>
        <div data-request-part="foot" className="flex shrink-0 flex-col">
          {edit == null && hidden.length > 0 && <Hidden characters={hidden} />}
          {failure != null && (
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <Notice>{failure}</Notice>
                {failedReply && (
                  <p
                    dir="auto"
                    className="text-text-primary max-h-24 overflow-y-auto text-sm wrap-anywhere whitespace-pre-wrap select-text"
                  >
                    {failedReply}
                  </p>
                )}
              </div>
              {retry}
            </div>
          )}
          {/* The message field has its own way out and its own way to send. */}
          <div
            data-request-part="slot"
            className="flex flex-col gap-3"
            {...(place === 'joined' && { inert: '', 'aria-hidden': true })}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }): ReactElement => (
  <p data-request-part="note" className="text-text-secondary text-xs" aria-hidden="true">
    {children}
  </p>
);

const Notice = ({ id, children }: { id?: string; children: ReactNode }): ReactElement => (
  <p id={id} className="text-text-warning flex items-start gap-1.5 text-xs" role="alert">
    <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
    {children}
  </p>
);

/** A call this person can answer, with one press of a button or in a field of the card. */
function Answerable({
  approval,
  note,
  onRespond,
  ...frame
}: RequestProps & { approval: NonNullable<Review['config']> }): ReactElement {
  const localize = useLocalize();
  const lockedId = useId();
  const root = useRef<HTMLDivElement>(null);
  useFit();
  const { review, actionId } = frame;
  const { name, arguments: args } = review.request;
  const decision = useDecision({
    ...requestProps(actionId, review, approval),
    said: getToolCallIntent(args) || undefined,
    runs: review.preview.kind === 'command',
    several: frame.index != null,
  });
  const { allowed, available, canAlways, decided, field, unavailable } = decision;
  const sent = useMemo(() => asSent(review, decided), [review, decided]);
  const { onTextKeyDown } = useFieldKeys((repeat) => {
    if (!repeat) decision.send();
  });

  /** Buttons and fields take each other's place, so focus goes on to what stands there now. Only
   *  after a press in the card: a card that is drawn anew takes no focus. */
  const stage = decided != null ? 'decided' : (field ?? 'open');
  const before = useRef(stage);
  useEffect(() => {
    const last = before.current;
    before.current = stage;
    if (last === stage) return;
    const active = document.activeElement;
    const card = root.current;
    if (card == null || (active !== document.body && !card.contains(active))) return;
    if (stage === 'decided') {
      card.querySelector<HTMLElement>('[data-decision="undo"]')?.focus();
    } else if (stage === 'open') {
      const back = last === 'respond' ? '[data-decision="respond"]' : '[data-decision="approve"]';
      (
        card.querySelector<HTMLElement>(back) ?? card.querySelector<HTMLElement>('[data-decision]')
      )?.focus();
    } else {
      const text = card.querySelector<HTMLTextAreaElement>('[data-decision-field]');
      text?.focus();
      text?.setSelectionRange(text.value.length, text.value.length);
    }
  }, [stage]);

  /** The menu beside Approve says why nothing is remembered. Without it the card does. */
  const inMenu = !canAlways && allowed.has('approve') && allowed.has('edit');
  const scope = approval.remember_scope;
  return (
    <Frame
      {...frame}
      review={sent}
      root={root}
      edit={field === 'edit' ? <EditField decision={decision} /> : undefined}
      onEscape={field != null ? decision.close : undefined}
    >
      {field === 'respond' && (
        <TextareaAutosize
          value={decision.text}
          disabled={decision.locked}
          onChange={(event) => decision.type(event.target.value)}
          onKeyDown={onTextKeyDown}
          minRows={1}
          maxRows={8}
          variant="field-tray"
          className="resize-none"
          placeholder={localize('com_ui_respond_placeholder')}
          aria-label={localize('com_ui_respond')}
          data-decision-field=""
        />
      )}
      {unavailable != null && !inMenu && (
        <p className="text-text-secondary text-xs">{localize(UNAVAILABLE[unavailable])}</p>
      )}
      {scope != null && allowed.has('approve') && (
        <p className="text-text-secondary text-xs">
          {localize(
            scope === 'chat'
              ? 'com_ui_tool_approval_remember_chat'
              : 'com_ui_tool_approval_remember_always',
          )}
        </p>
      )}
      {!available && <Notice id={lockedId}>{localize('com_ui_approval_unavailable')}</Notice>}
      <Actions
        toolName={name}
        decision={decision}
        describedBy={available ? undefined : lockedId}
        onRespond={onRespond}
      />
      {note != null && <Note>{note}</Note>}
    </Frame>
  );
}

/**
 * One waiting call: a single one as a card of its own, one of several as a row in their shared
 * card. Without a known way to answer it says so and has no buttons.
 */
export default function Request(props: RequestProps): ReactElement {
  const localize = useLocalize();
  const { actionId } = props;
  const { config, request } = props.review;
  const { registerToolCall, unregisterToolCall } = useApprovalContext();
  /** One that cannot be answered counts as well: the others must not go out without it. */
  useEffect(() => {
    registerToolCall(actionId, request.tool_call_id);
    return () => unregisterToolCall(actionId, request.tool_call_id);
  }, [registerToolCall, unregisterToolCall, actionId, request.tool_call_id]);
  if (!isAnswerable(config)) {
    return (
      <Frame {...props}>
        <Notice>
          {localize(
            props.index == null ? 'com_ui_approval_unavailable' : 'com_ui_requests_blocked',
          )}
        </Notice>
        {props.note != null && <Note>{props.note}</Note>}
      </Frame>
    );
  }
  return <Answerable {...props} approval={config} />;
}
