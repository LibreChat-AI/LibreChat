import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { useQueries } from '@tanstack/react-query';
import { QueryKeys, dataService } from 'librechat-data-provider';
import {
  Button,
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
import type { RefObject } from 'react';
import {
  useRevokeAll,
  failureLabel,
  useRevokeLink,
  useLinksSummary,
  useProviderLinks,
} from './queries';
import { useBackgroundSignInQuery } from '~/data-provider/BackgroundSignIn';
import Confirm from '~/components/Nav/SettingsTabs/Integrations/Confirm';
import { failedRead } from '~/utils/reload';
import { ErrorCard } from '~/components/ui';
import ProviderIcon from './ProviderIcon';
import { useLocalize } from '~/hooks';
import useNotify from '../useNotify';
import Loading from '../Loading';
import Hint from './Hint';
import Row from './Row';

/** The filter appears only once there are more rows than fit at a glance. */
export const FILTER_THRESHOLD = 5;

interface ManageProps {
  principalKey: string;
  summary: ChannelProviderSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
}

/** Slack rows name their agent; an unreadable name uses a human label. */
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
  return new Map(ids.map((id, index) => [id, results[index]?.data?.name]));
}

export function useAccounts({
  principalKey,
  provider,
  open,
  onOpenChange,
  linkable = false,
}: {
  principalKey: string;
  provider: ChannelLinkProvider;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  linkable?: boolean;
}) {
  const localize = useLocalize();
  const notify = useNotify();
  const id = useId();

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const bulkRef = useRef<HTMLButtonElement | null>(null);
  const bulkAsked = useRef(false);
  /** Set when Unlink active succeeded: its button is about to go, whatever this render shows. */
  const bulkDone = useRef(false);
  /** Set when a close was asked for while a write was in flight; the write's outcome decides it. */
  const closing = useRef(false);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const [section, setSection] = useState<HTMLElement | null>(null);
  const boundary = section?.closest<HTMLElement>('[role="dialog"]') ?? null;
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [bulk, setBulk] = useState(false);
  const [after, setAfter] = useState<string | null>(null);
  /** The error count left by a failed Load more; a later refresh failure raises the count. */
  const [nextError, setNextError] = useState<number | null>(null);
  const counts = useLinksSummary(open ? principalKey : '');
  const summary = counts.data?.providers.find((row) => row.provider === provider);
  const activeCount = summary?.activeCount ?? 0;
  const links = useProviderLinks(principalKey, provider, open && !!summary);
  const revoke = useRevokeLink(principalKey, provider);
  const revokeAll = useRevokeAll(principalKey, provider);
  const busy = revoke.isLoading || revokeAll.isLoading;
  // After a failed read (a reconciling reread included) the rows may hold revisions the server
  // already moved past, so writes wait for a successful Retry; closing the dialog does not.
  const locked = busy || links.isError;
  // Unlink active sends the summary's active count; a summary that failed to refresh may count
  // links already revoked, so the bulk action waits until it is read again.
  const stale = locked || counts.isError;
  const listed = !summary || failedRead(links) ? undefined : links.data;
  const items = useMemo(() => listed?.pages.flatMap((page) => page.items) ?? [], [listed]);
  const names = useAgentNames(items, provider);
  const slack = provider === 'slack';
  const signIn = useBackgroundSignInQuery(open && !!summary);
  const consequence = signIn.data?.connected
    ? localize('com_ui_channel_links_background_sign_in')
    : undefined;
  /* A next page fetched during a reread would cancel it and append to stale rows, so it waits,
   * and asks for nothing when the reread fails. Read during render, so React Query re-renders
   * for it and the click sees a reread that is running. */
  const { isFetching } = links;
  const more = () =>
    void Promise.resolve(isFetching && links.refetch({ cancelRefetch: false })).then(
      async (reread) => {
        if (reread && reread.isError) return;
        const next = await links.fetchNextPage();
        setNextError(next.isError ? next.errorUpdateCount : null);
      },
    );
  const title = localize(slack ? 'com_ui_slack_workspaces_title' : 'com_ui_discord_name');
  if (bulk && !busy && activeCount < 2) setBulk(false);
  const bulkLabel = localize(
    slack ? 'com_ui_channel_links_slack_revoke_all' : 'com_ui_channel_links_discord_revoke_all',
    { count: activeCount },
  );

  const label = (link: ChannelProviderLink) => {
    if (slack) {
      if (link.scopeType === 'workspace') {
        return link.workspaceName || localize('com_ui_channels_slack');
      }
      return names.get(link.agentId ?? '') ?? localize('com_ui_channel_link_agent_fallback');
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
    const handle = link.actorHandle && '@' + link.actorHandle.replace(/^@/, '');
    if (handle && link.workspaceName)
      return localize('com_ui_channel_links_in', { 0: handle, 1: link.workspaceName });
    return handle || link.workspaceName;
  };
  const filterable = items.length > FILTER_THRESHOLD || filter.length > 0;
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

  useEffect(() => {
    if (!bulk && bulkAsked.current)
      ((bulkDone.current ? null : bulkRef.current) ?? headingRef.current)?.focus();
    bulkAsked.current = bulk;
    bulkDone.current = false;
  }, [bulk]);

  const dismiss = () => {
    closing.current = false;
    setConfirm(null);
    setBulk(false);
    setFilter('');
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

  const escape = (event: KeyboardEvent) => {
    if (busy) return;
    if (confirm || bulk) {
      event.preventDefault();
      setConfirm(null);
      setBulk(false);
    }
  };
  const body = (
    <section ref={setSection} className="flex flex-col gap-3">
      <h3 className={labelVariants({ variant: 'section' })}>
        {localize('com_ui_integrations_accounts')}
      </h3>
      {filterable && (
        <FilterInput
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
      {(counts.isLoading || (summary && links.isLoading)) && <Loading />}
      {summary && links.isError && (
        <ErrorCard
          message={localize(
            failureLabel(
              links.error,
              slack ? 'com_ui_channel_links_read_error' : 'com_ui_discord_links_read_error',
            ),
          )}
          action={{
            label: localize('com_ui_retry'),
            onClick: () =>
              links.data && nextError === links.errorUpdateCount ? more() : void links.refetch(),
          }}
        />
      )}
      {counts.isError && (!summary || !links.isError) && (
        <ErrorCard
          message={localize(failureLabel(counts.error))}
          action={{ label: localize('com_ui_retry'), onClick: () => void counts.refetch() }}
        />
      )}
      {!counts.isError &&
        counts.data &&
        (!summary || (listed && !links.isError && !items.length && !links.hasNextPage)) &&
        (linkable ? (
          <Hint provider={provider} />
        ) : (
          <p className="text-text-secondary text-center text-sm">
            {localize(slack ? 'com_ui_channel_link_empty' : 'com_ui_discord_links_empty')}
          </p>
        ))}
      {visible.length > 0 && (
        <ul aria-label={title} className="flex flex-col gap-3">
          {visible.map((link) => (
            <Row
              key={link.linkId}
              boundary={boundary}
              link={link}
              provider={localize(slack ? 'com_ui_slack_workspaces_title' : 'com_ui_discord_name')}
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
            links.hasNextPage ? 'com_ui_channel_links_filter_loaded' : 'com_ui_no_results_found',
          )}
        />
      )}
      {summary && links.hasNextPage && !links.isError && (
        <Button
          variant="outline"
          className="self-center"
          disabled={links.isFetchingNextPage || busy}
          onClick={more}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
    </section>
  );
  const footer = (
    <OGDialogFooter className="items-center empty:hidden">
      <Confirm
        open={bulk}
        title={bulkLabel}
        action={localize('com_ui_channel_unlink')}
        pending={busy}
        disabled={stale || activeCount < 2}
        onPendingEscape={() => close(false)}
        onOpenChange={setBulk}
        onConfirm={() =>
          revokeAll.mutate(activeCount, {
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
        <p>{localize('com_ui_channel_unlink_accounts', { 0: title, count: activeCount })}</p>
        {!slack && <p className="mt-2">{localize('com_ui_discord_cancel_pending_approvals')}</p>}
        {consequence && <p className="mt-2">{consequence}</p>}
      </Confirm>
      {!query && !confirm && listed && items.length > 0 && activeCount > 1 && (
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
          {localize('com_ui_channel_links_disconnect_all', { count: activeCount })}
        </Button>
      )}
    </OGDialogFooter>
  );
  const empty = counts.isSuccess && !counts.isFetching && !summary;
  return { body, footer, headingRef, busy, close, escape, title, empty, filterable, boundary };
}

export default function Manage({
  principalKey,
  summary,
  open,
  onOpenChange,
  triggerRef,
}: ManageProps) {
  const provider = summary.provider;
  const { body, footer, headingRef, busy, close, escape, title } = useAccounts({
    principalKey,
    provider,
    open,
    onOpenChange,
  });
  return (
    <OGDialog open={open} onOpenChange={close} triggerRef={triggerRef}>
      <OGDialogContent
        className="w-11/12 max-w-xl"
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
        onEscapeKeyDown={escape}
      >
        <OGDialogHeader className="flex-row items-center gap-3 pe-10 text-start">
          <ProviderIcon provider={provider} />
          <OGDialogTitle focusOutline="hidden" ref={headingRef} tabIndex={-1}>
            {title}
          </OGDialogTitle>
        </OGDialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">{body}</div>
        {footer}
      </OGDialogContent>
    </OGDialog>
  );
}
