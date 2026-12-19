import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react';
import { useHref, useNavigate } from 'react-router-dom';
import { Constants, EModelEndpoint } from 'librechat-data-provider';
import { ArrowUpRight, MessageSquarePlus, Pin, PinOff, X } from 'lucide-react';
import {
  Button,
  Spinner,
  OGDialogClose,
  OGDialogContent,
  OGDialogDescription,
  OGDialogHeader,
  OGDialogTitle,
  useMediaQuery,
} from '@librechat/client';
import type t from 'librechat-data-provider';
import type { MorphOffset } from './morph';
import Description, { getPlainDescription, isHtmlDescription } from '~/components/ui/Description';
import AgentContact, { resolveAgentContact } from './AgentContact';
import { useMarketplaceHost } from './MarketplaceContext';
import { useFavorites, useLocalize } from '~/hooks';
import OfficialAgentIcon from './OfficialAgentIcon';
import { cn, renderAgentAvatar } from '~/utils';
import ResetApprovals from './ResetApprovals';
import AgentCategoryBadge from './Category';
import { ZERO_MORPH_OFFSET } from './morph';
import CopyLink from './CopyLink';
import './motion.css';

interface AgentDetailContentProps {
  agent: t.Agent;
  /**
   * Lifecycle phase for the dialog transition when hosted by the virtualized grid:
   * `open` presents the dialog, `closing` runs the compositor exit before unmount.
   * Omit when rendered standalone so Radix controls mounting directly.
   */
  morph?: 'open' | 'closing';
  /** Clamped directional offset toward the originating card for the surface transition. */
  originOffset?: MorphOffset;
  /**
   * True only after the per-agent access check returns 403/404. The selected snapshot
   * remains mounted for focus and dismissal, but controls that would act on it disappear.
   */
  actionsUnavailable?: boolean;
  /** Keep controls inert while the per-agent access check is still in flight. */
  actionsDisabled?: boolean;
}

const AgentDetailContent: React.FC<AgentDetailContentProps> = ({
  agent,
  morph,
  originOffset = ZERO_MORPH_OFFSET,
  actionsUnavailable = false,
  actionsDisabled = false,
}) => {
  const localize = useLocalize();
  const navigate = useNavigate();
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const titleRef = useRef<HTMLHeadingElement>(null);
  const unavailableRef = useRef<HTMLParagraphElement>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const prevMorphRef = useRef(morph);
  const id = useId();
  const { isFavoriteAgent, toggleFavoriteAgent, isUpdating } = useFavorites();
  const isFavorite = isFavoriteAgent(agent.id);
  const favoriteLabel = localize(isFavorite ? 'com_ui_unpin' : 'com_ui_pin');
  const FavoriteIcon = isFavorite ? PinOff : Pin;

  /** Keyed by text and occurrence, so a refresh that drops an earlier starter keeps the
   *  later ones mounted, and focused, instead of re-keying them by position. */
  const conversationStarters = useMemo(() => {
    const starters: Array<{ text: string; key: string }> = [];
    const occurrences = new Map<string, number>();
    for (const value of agent.conversation_starters ?? []) {
      const starter = value.trim();
      if (starter) {
        const occurrence = occurrences.get(starter) ?? 0;
        occurrences.set(starter, occurrence + 1);
        starters.push({ text: starter, key: `${starter}-${occurrence}` });
      }
      if (starters.length === Constants.MAX_CONVO_STARTERS) {
        break;
      }
    }
    return starters;
  }, [agent.conversation_starters]);
  const chatSearch = useMemo(
    () => new URLSearchParams({ endpoint: EModelEndpoint.agents, agent_id: agent.id }).toString(),
    [agent.id],
  );
  const { resetNewConversation } = useMarketplaceHost();
  const chatHref = useHref({ pathname: '/c/new', search: `?${chatSearch}` });

  const handleStartChat = (prompt?: string) => {
    const params = new URLSearchParams(chatSearch);
    if (prompt) {
      params.set('prompt', prompt);
    }
    /* The chat route initializes from these query params through `useQueryParams`, which
       keeps added conversations and leaves the new-chat message cache alone. Starting an
       agent from the marketplace is a new conversation with that agent, not another column
       beside whatever was already open and not the transcript the last one left under
       `NEW_CONVO` — both belong to the app's conversation state, so the host drops them
       the way `newConversation` used to. */
    resetNewConversation();
    navigate({ pathname: '/c/new', search: `?${params.toString()}` });
  };

  const shareUrl = useMemo(() => new URL(chatHref, window.location.origin).toString(), [chatHref]);

  const animateDialog = !reducedMotion;
  const forceMountDialog = morph != null && animateDialog;
  let dialogMotion: 'static' | 'animated' | 'standalone' = 'standalone';
  if (!animateDialog) {
    dialogMotion = 'static';
  } else if (morph != null) {
    dialogMotion = 'animated';
  }
  const phase = morph ?? 'open';
  const contact = resolveAgentContact(agent);
  const richDescription = isHtmlDescription(agent.description);
  const description =
    getPlainDescription(agent.description).trim() || localize('com_agents_description_empty');

  /**
   * When a user reopens the same card mid-close while `forceMount` still holds the
   * dialog mounted, Radix does not remount its FocusScope, so move focus back to
   * the title explicitly so keyboard navigation and Escape continue working.
   */
  useEffect(() => {
    if (prevMorphRef.current === 'closing' && morph === 'open') {
      titleRef.current?.focus();
    }
    prevMorphRef.current = morph;
  }, [morph]);

  /**
   * A revalidation can replace the agent with a record that drops the control the reader
   * is on: a conversation starter the owner removed, or every action once access is
   * revoked. Removing a focused element does not fire `blur` reliably across browsers,
   * so the last focused control is remembered on focus alone and checked for
   * `isConnected` after each commit. When it is gone and nothing else took focus, focus
   * moves to the unavailable notice when it is shown, and to the dialog title otherwise.
   */
  useLayoutEffect(() => {
    const focused = lastFocusedRef.current;
    if (focused == null || focused.isConnected) {
      return;
    }
    lastFocusedRef.current = null;
    const active = document.activeElement;
    if (active != null && active !== document.body && active.isConnected) {
      return;
    }
    (unavailableRef.current ?? titleRef.current)?.focus();
  });
  /** Focus inside a portaled child (a confirm dialog, a menu) is that child's to restore. */
  const handleFocusCapture = useCallback((event: React.FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.target)) {
      lastFocusedRef.current = event.target;
    }
  }, []);

  return (
    <OGDialogContent
      bare
      forceMount={forceMountDialog ? true : undefined}
      data-agent-detail-dialog={dialogMotion}
      className="inset-0 m-auto h-fit w-11/12 max-w-3xl data-[state=closed]:pointer-events-none"
      overlayClassName="data-[state=closed]:pointer-events-none"
      showCloseButton={false}
      onFocusCapture={handleFocusCapture}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        titleRef.current?.focus();
      }}
    >
      <div
        data-phase={phase}
        data-agent-detail-surface={dialogMotion === 'animated' ? phase : undefined}
        style={
          {
            '--agent-morph-x': `${originOffset.x}px`,
            '--agent-morph-y': `${originOffset.y}px`,
          } as React.CSSProperties
        }
        className="rounded-theme-surface bg-surface-dialog high-contrast:border high-contrast:border-solid high-contrast:border-border-medium high-contrast:shadow-none relative flex max-h-[88dvh] w-full flex-col overflow-hidden shadow-lg"
      >
        <div className="relative z-10 flex shrink-0 items-start justify-between gap-4 px-5 pt-5 sm:px-6 sm:pt-6">
          {agent.category != null && agent.category !== '' && (
            <div className="min-w-0">
              <AgentCategoryBadge category={agent.category} />
            </div>
          )}
          <div className="ms-auto shrink-0">
            <OGDialogClose asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="-me-2 -mt-2 shrink-0"
                aria-label={localize('com_ui_close')}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </OGDialogClose>
          </div>
        </div>

        <div className="relative z-10 min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-5 sm:px-6 sm:pb-6">
          <OGDialogHeader className="space-y-0 text-start">
            <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-start sm:gap-5">
              <div className="shrink-0">
                {renderAgentAvatar(agent, {
                  size: 'md',
                  showBorder: false,
                  className: 'rounded-full bg-surface-tertiary ring-1 ring-border-chrome',
                })}
              </div>
              <div className="min-w-0 flex-1 sm:self-center">
                <OGDialogTitle
                  focusOutline="hidden"
                  ref={titleRef}
                  tabIndex={-1}
                  aria-label={agent.name?.trim() || localize('com_ui_agent')}
                  className="flex min-w-0 items-center text-2xl leading-tight font-semibold sm:text-3xl"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 truncate">
                      {agent.name?.trim() || localize('com_ui_agent')}
                    </span>
                    {agent.is_official === true && <OfficialAgentIcon />}
                  </span>
                </OGDialogTitle>
                {/* Sanitized markup can carry blocks of its own, so the rich branch is a
                    block and plain text stays inside a semantic paragraph. */}
                {richDescription ? (
                  <div className="text-text-secondary relative mt-3 text-sm leading-7 break-words whitespace-pre-wrap sm:text-base">
                    <Description
                      description={agent.description}
                      className="[&_a]:underline [&_a]:underline-offset-2 [&_img]:inline-block [&_img]:max-w-full"
                    />
                  </div>
                ) : (
                  <p className="text-text-secondary relative mt-3 text-sm leading-7 break-words whitespace-pre-wrap sm:text-base">
                    {description}
                  </p>
                )}
              </div>
            </div>
            <OGDialogDescription className="sr-only">
              {localize('com_agents_details_hint')}
            </OGDialogDescription>
          </OGDialogHeader>

          {actionsUnavailable && (
            <p
              ref={unavailableRef}
              className="text-text-secondary mt-8 text-sm"
              role="status"
              tabIndex={-1}
            >
              {localize('com_agents_not_available')}
            </p>
          )}

          {!actionsUnavailable && conversationStarters.length > 0 && (
            <section className="mt-8" aria-labelledby={`${id}-starters`}>
              <h3 id={`${id}-starters`} className="text-text-primary text-sm font-semibold">
                {localize('com_agents_starters_heading')}
              </h3>
              <p className="text-text-secondary mt-1 text-sm leading-6">
                {localize('com_agents_starters_hint')}
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {conversationStarters.map((starter) => (
                  <Button
                    key={starter.key}
                    variant="outline"
                    className="h-auto min-h-14 text-start whitespace-normal"
                    aria-disabled={actionsDisabled || undefined}
                    onClick={() => {
                      if (!actionsDisabled) {
                        handleStartChat(starter.text);
                      }
                    }}
                  >
                    <span className="flex w-full items-start justify-between gap-3 py-3">
                      <span className="min-w-0 break-words">{starter.text}</span>
                      <ArrowUpRight className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                    </span>
                  </Button>
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="relative z-10 shrink-0">
          <div className="grid gap-3 p-5 sm:flex sm:items-center sm:justify-between sm:gap-4 sm:p-6">
            {contact != null && (
              <div className="min-w-0">
                <AgentContact agent={agent} compact className="text-sm" />
              </div>
            )}
            {!actionsUnavailable && (
              <div className="grid gap-2 sm:ms-auto sm:flex sm:items-center sm:gap-2">
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="dense"
                    aria-label={favoriteLabel}
                    aria-pressed={isFavorite}
                    aria-busy={isUpdating}
                    aria-disabled={actionsDisabled || isUpdating || undefined}
                    onClick={() => {
                      if (!actionsDisabled && !isUpdating) {
                        toggleFavoriteAgent(agent.id);
                      }
                    }}
                    className="min-w-0"
                  >
                    <span
                      className={cn('flex min-w-0 items-center gap-2', isUpdating && 'opacity-50')}
                    >
                      {isUpdating ? (
                        <Spinner className="size-4 shrink-0" aria-hidden="true" />
                      ) : (
                        <FavoriteIcon className="size-4 shrink-0" aria-hidden="true" />
                      )}
                      <span className="truncate">{favoriteLabel}</span>
                    </span>
                  </Button>
                  <CopyLink url={shareUrl} disabled={actionsDisabled} />
                  <ResetApprovals agentId={agent.id} disabled={actionsDisabled} />
                </div>
                <Button
                  className="w-full sm:w-auto"
                  aria-disabled={actionsDisabled || undefined}
                  onClick={() => {
                    if (!actionsDisabled) {
                      handleStartChat();
                    }
                  }}
                >
                  <MessageSquarePlus className="size-theme-icon" aria-hidden="true" />
                  {localize('com_agents_start_chat')}
                </Button>
              </div>
            )}
          </div>
        </div>
      </div>
    </OGDialogContent>
  );
};

export default AgentDetailContent;
