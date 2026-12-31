import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Search, Link2 } from 'lucide-react';
import { useQueries } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import {
  Button,
  ErrorCard,
  FilterInput,
  EmptyState,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogFooter,
  labelVariants,
  OGDialogContent,
} from '@librechat/client';
import type {
  ChannelProviderSummary,
  ChannelProviderLink,
  ChannelLinkProvider,
} from 'librechat-data-provider';
import type { ReactNode, RefObject } from 'react';
import {
  useRevokeAll,
  failureLabel,
  useRevokeLink,
  useLinksSummary,
  useProviderLinks,
} from './queries';
import { useBackgroundSignInQuery } from '~/data-provider/BackgroundSignIn';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { failedRead } from '~/utils/reload';
import ProviderIcon from './ProviderIcon';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Loading from '../Loading';
import Row from './Row';

/** The filter appears only once there are more rows than fit at a glance. */
export const FILTER_THRESHOLD = 5;

interface ManageProps {
  children?: ReactNode;
  principalKey: string;
  summary: ChannelProviderSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

/** Slack rows name their agent; a name that cannot be read keeps the id, so rows stay distinct. */
function useAgentNames(links: ChannelProviderLink[], provider: ChannelLinkProvider) {
  const ids =
    provider === 'slack'
      ? [
          ...new Set(
            links.flatMap((link) => (link.scopeType === 'workspace' ? [] : (link.agentId ?? []))),
          ),
        ]
      : [];
  const results = useQueries({
    queries: ids.map((id) => ({
      queryKey: [QueryKeys.agent, id],
      queryFn: () => dataService.getAgentById({ agent_id: id }),
      retry: false,
      staleTime: 5000,
    })),
  });
  return new Map(ids.map((id, index) => [id, results[index]?.data?.name ?? id]));
}

export default function Manage({
  children,
  principalKey,
  summary,
  open,
  onOpenChange,
  triggerRef,
}: ManageProps) {
  const localize = useLocalize();
  const notify = useNotify();
  const id = useId();
  const { provider } = summary;
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const bulkRef = useRef<HTMLButtonElement | null>(null);
  const bulkConfirmRef = useRef<HTMLButtonElement | null>(null);
  const bulkAsked = useRef(false);
  /** Set when Disconnect all succeeded: its button is about to go, whatever this render shows. */
  const bulkDone = useRef(false);
  /** Set when a close was asked for while a write was in flight; the write's outcome decides it. */
  const closing = useRef(false);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const filterRef = useRef<HTMLInputElement>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState('');
  useEffect(() => {
    if (filterOpen) filterRef.current?.focus();
  }, [filterOpen]);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [bulk, setBulk] = useState(false);
  const [after, setAfter] = useState<string | null>(null);
  const linksKey = [QueryKeys.channelProviderLinks, principalKey, provider] as const;
  const countsKey = [QueryKeys.channelLinksSummary, principalKey] as const;
  const links = useProviderLinks(principalKey, provider, open);
  const linksFailure = useQueryFailure(links, `${principalKey}:${provider}:${open}`, linksKey);
  const revoke = useRevokeLink(principalKey, provider);
  const revokeAll = useRevokeAll(principalKey, provider);
  const busy = revoke.isLoading || revokeAll.isLoading;
  // After a failed read (a reconciling reread included) the rows may hold revisions the server
  // already moved past, so writes wait for a successful Retry; closing the dialog does not.
  const locked = busy || linksFailure != null;
  // Disconnect all sends the summary's active count; a summary that failed to refresh may count
  // links already revoked, so the bulk action waits until it is read again.
  const counts = useLinksSummary(principalKey);
  const countsFailure = useQueryFailure(counts, `${principalKey}:${open}`, countsKey);
  const stale = locked || countsFailure != null;
  const listed = failedRead(links) ? undefined : links.data;
  const items = useMemo(() => listed?.pages.flatMap((page) => page.items) ?? [], [listed]);
  const names = useAgentNames(items, provider);
  const slack = provider === 'slack';
  const signIn = useBackgroundSignInQuery(open);
  const consequence = signIn.data?.connected
    ? localize('com_ui_channel_links_background_sign_in')
    : undefined;
  /* A next page fetched during a reread would cancel it and append to stale rows, so it waits,
   * and asks for nothing when the reread fails. Read during render, so React Query re-renders
   * for it and the click sees a reread that is running. */
  const { isFetching } = links;
  const more = () =>
    void Promise.resolve(isFetching && links.refetch({ cancelRefetch: false })).then((reread) => {
      if (reread && reread.isError) return;
      return links.fetchNextPage({ cancelRefetch: false });
    });
  const title = localize(
    slack ? 'com_ui_channel_links_slack_title' : 'com_ui_channel_links_discord_title',
  );
  const bulkLabel = localize(
    slack ? 'com_ui_channel_links_slack_revoke_all' : 'com_ui_channel_links_discord_revoke_all',
    { count: summary.activeCount },
  );

  const label = (link: ChannelProviderLink) => {
    if (slack) {
      if (link.scopeType === 'workspace') {
        return link.workspaceName || localize('com_ui_channels_slack');
      }
      return names.get(link.agentId ?? '') ?? link.agentId ?? '';
    }
    return link.channelName
      ? '#' + link.channelName.replace(/^#/, '')
      : localize('com_ui_discord_channel');
  };
  const scope = (link: ChannelProviderLink) => {
    if (slack) {
      const { workspaceName: workspace, actorHandle: actor } = link;
      if (link.scopeType === 'workspace') {
        return actor ? '@' + actor.replace(/^@/, '') : undefined;
      }
      if (workspace && actor)
        return localize('com_ui_channel_links_slack_user_in', { 0: workspace, 1: actor });
      return workspace ?? (actor && localize('com_ui_channel_links_slack_user', { 0: actor }));
    }
    return (
      [link.workspaceName, link.actorHandle && '@' + link.actorHandle.replace(/^@/, '')]
        .filter(Boolean)
        .join(' · ') || undefined
    );
  };
  const query = filter.trim().toLowerCase();
  const visible = query
    ? items.filter((link) =>
        [label(link), link.workspaceName, link.channelName, link.actorHandle].some((text) =>
          text?.toLowerCase().includes(query),
        ),
      )
    : items;

  /** After a revocation lands, focus the next row that can still be disconnected, else the title. */
  useEffect(() => {
    if (after == null) return;
    const start = visible.findIndex((link) => link.linkId === after);
    const next = visible
      .slice(start + 1)
      .map((link) => buttons.current.get(link.linkId))
      .find((node) => node?.isConnected);
    (next ?? headingRef.current)?.focus();
    setAfter(null);
  }, [after, visible]);

  /** The footer confirmation takes focus, and gives it back to Disconnect all, or to the title
   *  after a successful Disconnect all, even if the refreshed summary has not rendered yet. */
  useEffect(() => {
    // A row confirmation opened while this one was asking keeps the focus it took.
    const inRow = document.activeElement?.closest('li') != null;
    if (bulk) bulkConfirmRef.current?.focus();
    else if (bulkAsked.current && !inRow)
      ((bulkDone.current ? null : bulkRef.current) ?? headingRef.current)?.focus();
    bulkAsked.current = bulk;
    bulkDone.current = false;
  }, [bulk]);

  const dismiss = () => {
    closing.current = false;
    setConfirm(null);
    setBulk(false);
    setFilter('');
    setFilterOpen(false);
    revoke.reset();
    revokeAll.reset();
    onOpenChange(false);
  };
  const close = (next: boolean) => {
    if (next) return onOpenChange(true);
    // A request in flight keeps the dialog: resetting it here would re-enable stale controls.
    // The close waits for the request instead, and a failure keeps the dialog for another try.
    if (busy) {
      closing.current = true;
      return;
    }
    dismiss();
  };
  /** Runs from a write's own callbacks, once its reread has settled and `busy` has cleared. */
  const settle = (succeeded: boolean) => {
    if (succeeded && closing.current) dismiss();
    closing.current = false;
  };

  return (
    <OGDialog open={open} onOpenChange={close} triggerRef={triggerRef}>
      <OGDialogContent
        className="w-11/12 max-w-lg"
        data-testid="channel-provider-links-manage"
        showCloseButton={!busy}
        onOpenAutoFocus={(event) => {
          // The title, not the close button or the first row's Disconnect, takes focus on open.
          event.preventDefault();
          headingRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          triggerRef.current?.focus();
        }}
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          if (busy) return;
          if (confirm) {
            event.preventDefault();
            setConfirm(null);
          } else if (bulk) {
            event.preventDefault();
            setBulk(false);
          }
        }}
      >
        <OGDialogHeader className="flex-row items-center gap-3 pe-10 text-start">
          <ProviderIcon provider={provider} />
          <OGDialogTitle ref={headingRef} tabIndex={-1}>
            {title}
          </OGDialogTitle>
        </OGDialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
          <h3 className={labelVariants({ variant: 'section' })}>
            {localize('com_ui_integrations_accounts')}
          </h3>
          {(items.length > FILTER_THRESHOLD || filterOpen) && (
            <Button
              variant="outline"
              disabled={busy}
              aria-expanded={filterOpen}
              onClick={() => {
                setFilterOpen(!filterOpen);
                setFilter('');
                setBulk(false);
              }}
            >
              {localize('com_ui_channel_links_filter')}
            </Button>
          )}
          {filterOpen && (
            <FilterInput
              ref={filterRef}
              disabled={busy}
              inputId={`${id}-filter`}
              surface="transparent"
              label={localize('com_ui_channel_links_filter')}
              value={filter}
              onChange={(event) => {
                setBulk(false);
                setConfirm(null);
                setFilter(event.target.value);
              }}
              resultCount={listed ? visible.length : undefined}
              hasMoreResults={links.hasNextPage === true}
            />
          )}
          {links.isLoading && !linksFailure && <Loading />}
          {linksFailure && (
            <ErrorCard
              message={localize(
                failureLabel(
                  linksFailure.error,
                  slack ? 'com_ui_channel_links_read_error' : 'com_ui_discord_links_read_error',
                ),
              )}
              manualRetryFailed={linksFailure.manualRetryFailed}
              action={retryAction(linksFailure, localize('com_ui_retry'))}
            />
          )}
          {countsFailure && !linksFailure && (
            <ErrorCard
              message={localize(
                failureLabel(countsFailure.error, 'com_ui_channel_links_read_error'),
              )}
              manualRetryFailed={countsFailure.manualRetryFailed}
              action={retryAction(countsFailure, localize('com_ui_retry'))}
            />
          )}
          {listed && items.length === 0 && (
            <EmptyState
              icon={Link2}
              title={localize(slack ? 'com_ui_channel_link_empty' : 'com_ui_discord_links_empty')}
            />
          )}
          {visible.length > 0 && (
            <ul aria-label={title} className="flex flex-col gap-5">
              {visible.map((link) => (
                <Row
                  key={link.linkId}
                  link={link}
                  provider={localize(
                    slack ? 'com_ui_slack_workspaces_title' : 'com_ui_discord_name',
                  )}
                  label={label(link)}
                  scope={scope(link) || undefined}
                  confirming={confirm === link.linkId}
                  busy={locked}
                  consequence={consequence}
                  register={(node) => {
                    if (node) buttons.current.set(link.linkId, node);
                    else buttons.current.delete(link.linkId);
                  }}
                  onAsk={() => {
                    revoke.reset();
                    revokeAll.reset();
                    setBulk(false);
                    setConfirm(link.linkId);
                  }}
                  onCancel={() => setConfirm(null)}
                  onConfirm={() =>
                    revoke.mutate(link, {
                      onSuccess: () => {
                        setConfirm(null);
                        setAfter(link.linkId);
                        notify.success('com_ui_channel_links_disconnected');
                        settle(true);
                      },
                      onError: (error) => {
                        setConfirm(null);
                        notify.error(failureLabel(error));
                        settle(false);
                      },
                    })
                  }
                />
              ))}
            </ul>
          )}
          {query && items.length > 0 && visible.length === 0 && (
            <EmptyState
              icon={Search}
              title={localize(
                links.hasNextPage
                  ? 'com_ui_channel_links_filter_loaded'
                  : 'com_ui_no_results_found',
              )}
            />
          )}
          {links.hasNextPage && !linksFailure && (
            <Button
              variant="outline"
              className="self-center"
              disabled={links.isFetchingNextPage || busy}
              onClick={more}
            >
              {localize('com_ui_load_more')}
            </Button>
          )}
          {children}
        </div>
        <OGDialogFooter className="items-center pt-2 empty:hidden">
          {bulk ? (
            <div
              role="group"
              aria-label={bulkLabel}
              className="flex flex-wrap items-center justify-end gap-2"
            >
              <span className="text-text-primary text-sm" aria-hidden="true">
                {bulkLabel}
              </span>
              {consequence && (
                <p
                  id={`${id}-consequence`}
                  className="text-text-secondary order-first w-full text-xs text-pretty"
                >
                  {consequence}
                </p>
              )}
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setBulk(false)}>
                {localize('com_ui_cancel')}
              </Button>
              <Button
                ref={bulkConfirmRef}
                variant="destructive"
                size="sm"
                aria-describedby={consequence ? `${id}-consequence` : undefined}
                disabled={stale}
                onClick={() =>
                  revokeAll.mutate(summary.activeCount, {
                    onSuccess: () => {
                      bulkDone.current = true;
                      notify.success('com_ui_channel_links_disconnected_all');
                      settle(true);
                    },
                    onError: (error) => {
                      notify.error(failureLabel(error));
                      settle(false);
                    },
                    onSettled: () => setBulk(false),
                  })
                }
              >
                {localize('com_ui_channel_link_revoke')}
              </Button>
            </div>
          ) : (
            !query &&
            !confirm &&
            listed &&
            items.length > 0 &&
            summary.activeCount > 0 &&
            (summary.activeCount > 1 || !items.some((link) => link.state === 'active')) && (
              <Button
                ref={bulkRef}
                variant="outline"
                disabled={stale}
                onClick={() => {
                  revoke.reset();
                  revokeAll.reset();
                  setConfirm(null);
                  setBulk(true);
                }}
              >
                {localize('com_ui_channel_links_disconnect_all', { count: summary.activeCount })}
              </Button>
            )
          )}
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
