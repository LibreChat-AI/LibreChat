import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import copy from 'copy-to-clipboard';
import { ChevronDown, Lightbulb } from 'lucide-react';
import { ContentTypes, readableReasoning } from 'librechat-data-provider';
import { Button, disclosureChevronVariants, useLocalize } from '@librechat/client';
import type { FocusEvent, MouseEvent, NamedExoticComponent } from 'react';
import {
  FloatingThinkingBar,
  ThinkingButton,
  ThinkingContent,
  ThinkingLabel,
  useInViewport,
} from './Thinking';
import { toolPanelSpacingClassName, useReasoningExpansion } from '../../react/parts/disclosure';
import useLazyCollapseBody from '../../react/parts/useLazyCollapseBody';
import { ReplyContext, useKeptFocus } from '../../react/parts/memory';
import { useMessagePartsHost } from '../../react/host';
import { NAV_CLEARANCE, ROW_GLYPH_SLOT } from './rows';
import useExpandCollapse from './useExpandCollapse';
import CopyButton from './CopyButton';
import { classes } from './classes';

const stripThinkTags = (reasoning: string): string =>
  reasoning
    .replace(/^<think>\s*/, '')
    .replace(/\s*<\/think>$/, '')
    .trim();

/** The reasoning to show and copy: wrapper tags and encoded provider payloads
 *  are removed, and while it streams, a trailing run that could still grow
 *  into a payload is held back until it is classified. */
const displayReasoning = (reasoning: string, streaming: boolean): string =>
  stripThinkTags(readableReasoning(reasoning, streaming));

const PEEK_SENTENCES = 4;

/** Tail of streaming reasoning, specifically the last few sentences, for the collapsed
 *  live peek. Bounds work on long reasoning by scanning only the trailing
 *  slice before splitting on sentence boundaries. */
const lastSentences = (text: string): string => {
  /** Stripped here as well as by the disclosures that own the text: the
   *  live card hands the peek a thought straight from the stream, tags on. */
  const tail = stripThinkTags(text).slice(-1200);
  if (!tail) {
    return '';
  }
  const sentences = tail.split(/(?<=[.!?])\s+/);
  return sentences.slice(-PEEK_SENTENCES).join(' ').trim();
};

/**
 * Collapsed live preview of streaming reasoning. Mirrors the expanded thought
 * panel. It uses the same rounded outline and text treatment, but with a border instead
 * of a surface fill, showing the trailing few sentences in a short,
 * bottom-pinned window whose top and bottom edges fade out, so the newest
 * thought stays in view while older lines scroll up and dissolve (the "thinking
 * out loud" treatment popularized by Grok). Decorative only (aria-hidden); the
 * toggle button above it provides the accessible control.
 */
export const StreamingThoughtPeek: NamedExoticComponent<{ text: string }> = memo(
  ({ text }: { text: string }) => {
    const ref = useRef<HTMLDivElement>(null);
    const { useFontSize } = useMessagePartsHost();
    const fontSize = useFontSize();
    const peek = useMemo(() => lastSentences(text), [text]);

    /** Pin to the newest content as tokens arrive. `overflow-hidden` elements
     *  are still scrollable programmatically, so the tail stays in view without
     *  exposing a scrollbar. */
    useEffect(() => {
      const el = ref.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }, [peek]);

    if (!peek) {
      return null;
    }

    return (
      <div
        aria-hidden="true"
        className="border-border-light rounded-theme-call mt-1 overflow-hidden border px-4 py-3"
        data-testid="streaming-thought-peek"
      >
        <div
          ref={ref}
          className={classes(
            /** Fixed-height window the text scrolls through. The one-line top pad
             *  keeps the first streaming line below the top fade (a blank line
             *  above it) instead of jammed against the faded edge. The fade itself
             *  is `.thought-peek` in the shared parts stylesheet: a mask stencil,
             *  not paint, so it is not a theme color. */
            'thought-peek text-text-primary h-[5.5rem] overflow-hidden pt-6.5 leading-6.5 break-words whitespace-pre-wrap',
            fontSize,
          )}
        >
          {peek}
        </div>
      </div>
    );
  },
);

StreamingThoughtPeek.displayName = 'StreamingThoughtPeek';

type ReasoningProps = {
  partKeyIndex?: number;
  reasoning: string;
  isLast: boolean;
  reasoningLabel?: string;
};

/**
 * Reasoning Component (MODERN SYSTEM)
 *
 * Used for structured content parts with ContentTypes.THINK type.
 * This handles modern message format where content is an array of typed parts.
 *
 * Pattern: `{ content: [{ type: "think", think: "<think>content</think>" }, ...] }`
 *
 * Used by:
 * - ContentParts.tsx → Part.tsx for structured messages
 * - Agent responses
 * - O-series models (o1, o3) with reasoning capabilities
 * - Modern Claude responses with thinking blocks
 *
 * Key differences from legacy Thinking.tsx:
 * - Works with content parts array instead of plain text
 * - Strips `<think>` tags instead of `:::thinking:::` markers
 * - Each THINK part has its own independent toggle button
 * - Can be interleaved with other content types
 *
 * For legacy text-based messages, see Thinking.tsx component.
 */
/** Reasoning that happened but whose text this view cannot show: detached
 *  subagent projections keep only a marker, and providers can return reasoning
 *  encrypted. Renders the shared reasoning header row without a disclosure. */
export const ReasoningMarker: NamedExoticComponent<{ label?: string; encrypted?: boolean }> = memo(
  ({ label, encrypted = false }: { label?: string; encrypted?: boolean }) => {
    const localize = useLocalize();
    if (encrypted) {
      return (
        <ThinkingLabel
          label={localize('com_ui_reasoning_encrypted')}
          title={localize('com_ui_reasoning_encrypted_description')}
        />
      );
    }
    const display = label?.trim() || localize('com_ui_thoughts');
    return <ThinkingLabel label={display} title={localize('com_ui_thoughts_unavailable')} />;
  },
);

ReasoningMarker.displayName = 'ReasoningMarker';

const Reasoning: NamedExoticComponent<ReasoningProps> = memo((props: ReasoningProps) => {
  const { reasoning, isLast, reasoningLabel, partKeyIndex = 0 } = props;
  const contentId = useId();
  const localize = useLocalize();
  const { useShowThinking, useMessage, useSmoothStreaming } = useMessagePartsHost();
  const showThinking = useShowThinking();
  const smoothStreaming = useSmoothStreaming();
  const [isExpanded, setIsExpanded] = useReasoningExpansion(partKeyIndex, showThinking);
  const [isBarVisible, setIsBarVisible] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const partKey = useContext(ReplyContext)?.keyAt(partKeyIndex);
  const setContainer = useKeptFocus(partKey == null ? undefined : `row:${partKey}`, containerRef);
  const {
    ref: headerRef,
    inViewport: headerInViewport,
    recheck: recheckHeader,
  } = useInViewport(isBarVisible && isExpanded);
  const { ref: expandRef } = useExpandCollapse(isExpanded);
  const { shouldRenderBody, mountBody, handleTransitionEnd } = useLazyCollapseBody(isExpanded);
  const { isSubmitting, isLatestMessage, nextType } = useMessage();
  const effectiveIsSubmitting = isLatestMessage ? isSubmitting : false;
  const streaming = effectiveIsSubmitting === true && isLast;

  const reasoningText = useMemo(
    () => displayReasoning(reasoning, streaming),
    [reasoning, streaming],
  );

  const handleClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      mountBody();
      setIsExpanded(!isExpanded);
    },
    [mountBody, isExpanded, setIsExpanded],
  );

  const handleFocus = useCallback(() => {
    recheckHeader();
    setIsBarVisible(true);
  }, [recheckHeader]);

  const handleBlur = useCallback((e: FocusEvent) => {
    if (!containerRef.current?.contains(e.relatedTarget as Node)) {
      setIsBarVisible(false);
    }
  }, []);

  const handleMouseEnter = useCallback(() => {
    recheckHeader();
    setIsBarVisible(true);
  }, [recheckHeader]);

  const handleMouseLeave = useCallback(() => {
    if (!containerRef.current?.contains(document.activeElement)) {
      setIsBarVisible(false);
    }
  }, []);

  const label = useMemo(() => {
    const generated = reasoningLabel?.trim();
    if (generated) {
      return generated;
    }
    return effectiveIsSubmitting && isLast
      ? localize('com_ui_thinking')
      : localize('com_ui_thoughts');
  }, [effectiveIsSubmitting, isLast, localize, reasoningLabel]);

  if (!reasoningText) {
    return null;
  }

  return (
    <div
      ref={setContainer}
      className="group/reasoning"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      <div className="group/thinking-container">
        <div className="my-1.5" ref={headerRef}>
          <ThinkingButton
            isExpanded={isExpanded}
            onClick={handleClick}
            label={label}
            content={reasoningText}
            contentId={contentId}
            animateLabel={
              smoothStreaming && effectiveIsSubmitting && Boolean(reasoningLabel?.trim())
            }
            shimmerLabel={effectiveIsSubmitting && isLast}
          />
          {!isExpanded && effectiveIsSubmitting && isLast && (
            <StreamingThoughtPeek text={reasoningText} />
          )}
        </div>
        <div
          id={contentId}
          role="group"
          aria-label={label}
          aria-hidden={!isExpanded || undefined}
          className={classes('part-expand', nextType !== ContentTypes.THINK && 'pb-4')}
          data-expanded={isExpanded ? 'true' : 'false'}
          onTransitionEnd={handleTransitionEnd}
        >
          <div className="overflow-hidden" ref={expandRef}>
            {shouldRenderBody && (
              <div className="relative">
                <ThinkingContent
                  animate={smoothStreaming && effectiveIsSubmitting && isLast && isExpanded}
                >
                  {reasoningText}
                </ThinkingContent>
                <FloatingThinkingBar
                  isVisible={isBarVisible && isExpanded && !headerInViewport}
                  isExpanded={isExpanded}
                  onClick={handleClick}
                  content={reasoningText}
                  contentId={contentId}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

Reasoning.displayName = 'Reasoning';

type ReasoningCompactProps = {
  partKeyIndex?: number;
  reasoning: string;
  label: string;
  /** The host's thoughts-visible preference, supplied by the group rather
   *  than read from the app store, so a grouped thought stays movable with
   *  the feature that renders it. */
  showThinking: boolean;
  /** True while this is the reasoning part currently streaming. Drives the
   *  collapsed grok-style live peek. */
  isStreaming?: boolean;
};

/**
 * Compact reasoning row for use INSIDE a ToolCallGroup. Keeps the tool-row
 * header rhythm (icon + label + chevron) so an interleaved thought reads as a
 * sibling of the surrounding tool calls, while retaining the standalone
 * {@link Reasoning} affordances: a hover-revealed copy button on the header and
 * a floating collapse + copy bar inside the rounded content panel.
 */
export const ReasoningCompact: NamedExoticComponent<ReasoningCompactProps> = memo(
  ({
    reasoning,
    label,
    showThinking,
    isStreaming = false,
    partKeyIndex = 0,
  }: ReasoningCompactProps) => {
    const contentId = useId();
    const localize = useLocalize();
    const { useFontSize } = useMessagePartsHost();
    const fontSize = useFontSize();
    const [isExpanded, setIsExpanded] = useReasoningExpansion(partKeyIndex, showThinking);
    const [isBarVisible, setIsBarVisible] = useState(false);
    const [isCopied, setIsCopied] = useState(false);
    const containerRef = useRef<HTMLDivElement>(null);
    const partKey = useContext(ReplyContext)?.keyAt(partKeyIndex);
    const setContainer = useKeptFocus(partKey == null ? undefined : `row:${partKey}`, containerRef);
    const {
      ref: headerRef,
      inViewport: headerInViewport,
      recheck: recheckHeader,
    } = useInViewport(isBarVisible && isExpanded);
    const { ref: expandRef } = useExpandCollapse(isExpanded);
    /** Collapsed is the default whenever thoughts are hidden, and a streaming
     *  THINK part re-renders on every delta. Keeping the full text mounted
     *  behind the invisible panel made long reasoning streams progressively
     *  more expensive on top of the visible peek. */
    const { shouldRenderBody, mountBody, handleTransitionEnd } = useLazyCollapseBody(isExpanded);

    const reasoningText = useMemo(
      () => displayReasoning(reasoning, isStreaming),
      [reasoning, isStreaming],
    );

    const handleToggle = useCallback(
      (e: MouseEvent<HTMLButtonElement>) => {
        e.preventDefault();
        mountBody();
        setIsExpanded(!isExpanded);
      },
      [mountBody, isExpanded, setIsExpanded],
    );

    const handleCopy = useCallback(() => {
      if (!copy(reasoningText, { format: 'text/plain' })) {
        return;
      }
      setIsCopied(true);
      setTimeout(() => setIsCopied(false), 2000);
    }, [reasoningText]);

    const revealBar = useCallback(() => {
      recheckHeader();
      setIsBarVisible(true);
    }, [recheckHeader]);
    const hideBar = useCallback(() => {
      if (!containerRef.current?.contains(document.activeElement)) {
        setIsBarVisible(false);
      }
    }, []);
    const handleBlur = useCallback((e: FocusEvent) => {
      if (!containerRef.current?.contains(e.relatedTarget as Node)) {
        setIsBarVisible(false);
      }
    }, []);

    if (!reasoningText) {
      return null;
    }

    return (
      <div
        ref={setContainer}
        className="group/reasoning-compact"
        onMouseEnter={revealBar}
        onMouseLeave={hideBar}
        onFocus={revealBar}
        onBlur={handleBlur}
      >
        <div
          ref={headerRef}
          className={classes(
            'relative my-1.5 flex h-5 shrink-0 items-center gap-1.5',
            NAV_CLEARANCE.pad,
          )}
        >
          <Button
            variant="disclosure"
            onClick={handleToggle}
            aria-expanded={isExpanded}
            aria-controls={contentId}
            className="group/disclosure min-w-0 flex-1"
          >
            <span className={ROW_GLYPH_SLOT} aria-hidden="true">
              <Lightbulb className="text-text-secondary size-4 shrink-0" />
            </span>
            <span className="tool-status-text text-text-secondary font-medium">{label}</span>
            <ChevronDown
              className={classes(
                disclosureChevronVariants({ expanded: isExpanded }),
                'ms-auto size-4 translate-y-[1px]',
              )}
              aria-hidden="true"
            />
          </Button>
          {isExpanded && (
            <CopyButton
              isCopied={isCopied}
              iconOnly
              compact
              onClick={handleCopy}
              label={localize('com_ui_copy_thoughts_to_clipboard')}
              copiedLabel={localize('com_ui_copied_to_clipboard')}
              /** Laid over the row's end, inside the chevron, so the chevron
               *  lines up with every tool row's instead of moving left of it. */
              className={classes(
                'absolute end-6 shrink-0 opacity-0 transition-opacity',
                NAV_CLEARANCE.edge,
                'group-focus-within/reasoning-compact:opacity-100 group-hover/reasoning-compact:opacity-100',
                'focus-visible:opacity-100',
              )}
            />
          )}
        </div>
        {!isExpanded && isStreaming && <StreamingThoughtPeek text={reasoningText} />}
        <div
          id={contentId}
          role="group"
          aria-label={label}
          aria-hidden={!isExpanded || undefined}
          className="part-expand"
          data-expanded={isExpanded ? 'true' : 'false'}
          onTransitionEnd={handleTransitionEnd}
        >
          <div className="overflow-hidden" ref={expandRef}>
            {shouldRenderBody && (
              <div
                className={classes(
                  toolPanelSpacingClassName,
                  'border-border-light bg-surface-secondary rounded-theme-call text-text-secondary relative border p-3',
                )}
              >
                <p className={classes('leading-6.5 whitespace-pre-wrap', fontSize)}>
                  {reasoningText}
                </p>
                <FloatingThinkingBar
                  isVisible={isBarVisible && isExpanded && !headerInViewport}
                  isExpanded={isExpanded}
                  onClick={handleToggle}
                  content={reasoningText}
                  contentId={contentId}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    );
  },
);

ReasoningCompact.displayName = 'ReasoningCompact';

export default Reasoning;
