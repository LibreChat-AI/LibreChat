import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { atom, Provider, useAtom } from 'jotai';
import { ChevronRight, Link2Off } from 'lucide-react';
import { CopyButton } from '@librechat/chat/components';
import { dataService, MutationKeys, QueryKeys } from 'librechat-data-provider';
import {
  useInfiniteQuery,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Alert,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Chip,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconButton,
  Input,
  Label,
  OGDialog,
  OGDialogTemplate,
  Spinner,
  TooltipAnchor,
} from '@librechat/client';
import type {
  ChannelLinkView,
  DiscordDmIssuedCode,
  DiscordDmSelectionView,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import { discordErrorLabel, isUnreachable } from './discord/errors';
import { useLocalize, useCopyToClipboard } from '~/hooks';
import { LinkAgentName } from './Links';
import Notice from './Notice';

const editorAtom = atom<ChannelLinkView | null>(null);
const confirmAtom = atom<DiscordDmSelectionView | null>(null);
const codeAtom = atom<DiscordDmIssuedCode | null>(null);
const expiredAtom = atom(false);
/** Whether the person opened the code's how-to details. */
const detailsOpenAtom = atom(false);
const states: Record<DiscordDmSelectionView['state'], TranslationKeys> = {
  active: 'com_ui_channel_link_active',
  revoked: 'com_ui_channel_link_revoked',
  expired: 'com_ui_channel_link_status_expired',
  unavailable: 'com_ui_channels_workspace_unavailable_status',
};
const tones = {
  active: 'success',
  revoked: 'neutral',
  expired: 'warning',
  unavailable: 'error',
} as const satisfies Record<
  DiscordDmSelectionView['state'],
  'success' | 'neutral' | 'warning' | 'error'
>;
const dmOverrides = {
  read: 'com_ui_discord_dm_load_failed',
  known: {
    '403': 'com_ui_discord_dm_changed',
    disabled: 'com_ui_discord_dm_disabled',
    changed: 'com_ui_discord_dm_changed',
    forbidden: 'com_ui_discord_dm_changed',
  },
} as const;

/** Whether the management notice beside this section is showing that the server is unreachable.
 *  A 403 on either management read hides management entirely, so nothing covers this section then. */
function useManagementUnreachable(principalKey: string, enabled: boolean): boolean {
  const client = useQueryClient();
  return useSyncExternalStore(
    (notify) => client.getQueryCache().subscribe(notify),
    () => {
      if (!enabled) return false;
      const errors = [QueryKeys.discordApps, QueryKeys.discordGuilds].map((queryKey): unknown => {
        const state = client.getQueryState([queryKey, principalKey]);
        return state?.status === 'error' ? state.error : undefined;
      });
      const forbidden = errors.some(
        (error) =>
          typeof error === 'object' && error !== null && 'status' in error && error.status === 403,
      );
      return !forbidden && errors.some((error) => error !== undefined && isUnreachable(error));
    },
  );
}

/** The selection UI and its temporary code belong to one signed-in principal. */
export default function Dm({
  principalKey,
  covered = false,
}: {
  principalKey: string;
  /** Inside the Discord dialog, whose own notice already names an unreachable server. */
  covered?: boolean;
}) {
  return (
    <Provider key={principalKey}>
      <Selections principalKey={principalKey} covered={covered} />
    </Provider>
  );
}

/** A name with its state and detail on the left and its actions on the right. */
function Row({
  name,
  chip,
  detail,
  action,
}: {
  name: ReactNode;
  chip: ReactNode;
  detail: ReactNode;
  action: ReactNode;
}) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={`${id}-name`} className="flex items-center gap-3 py-2">
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <p id={`${id}-name`} className="text-sm font-medium break-words">
          {name}
        </p>
        {chip}
        {detail}
      </div>
      <div className="flex shrink-0 items-center gap-1">{action}</div>
    </div>
  );
}

function Code({ link, principalKey }: { link: ChannelLinkView; principalKey: string }) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const mounted = useRef(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const [code, setCode] = useAtom(codeAtom);
  const [expired, setExpired] = useAtom(expiredAtom);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useAtom(detailsOpenAtom);
  const copyCode = useCopyToClipboard({ text: code?.code });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setCode(null);
      setExpired(false);
    };
  }, [setCode, setExpired]);
  useEffect(() => {
    if (!code) return;
    codeInput.current?.focus();
    const timer = setTimeout(
      () => {
        setCode(null);
        setExpired(true);
      },
      Math.max(0, code.expiresAtMs - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [code, setCode, setExpired]);
  const cancelReads = () => client.cancelQueries([QueryKeys.channelLinks, principalKey]);
  const issue = useMutation({
    mutationKey: [MutationKeys.discordDmSelections, principalKey, 'issue'],
    retry: false,
    // Return no secret to React Query: only this mounted, scoped store receives the code.
    mutationFn: async () => {
      const result = await dataService.issueDiscordDmCode({
        linkId: link.linkId,
        expectedLinkRevision: link.revision,
      });
      if (mounted.current) setCode(result);
    },
    onMutate: async () => {
      setCode(null);
      setExpired(false);
      setCopied(false);
      setCopyFailed(false);
      await cancelReads();
    },
    onError: cancelReads,
    onSettled: async () => {
      await cancelReads();
      await client.invalidateQueries([QueryKeys.channelLinks, principalKey]);
    },
  });
  return (
    <div className="space-y-3">
      <p className="text-sm">
        <LinkAgentName agentId={link.identity.agentId} />
      </p>
      {link.identity.provider === 'discord' && (
        <Collapsible open={detailsOpen} onOpenChange={setDetailsOpen}>
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="sm">
              <ChevronRight
                className={detailsOpen ? 'size-4 shrink-0 rotate-90' : 'size-4 shrink-0'}
                aria-hidden="true"
              />
              {localize('com_ui_channel_link_details')}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <p className="text-text-secondary mt-2 text-xs break-all">
              {localize('com_ui_channel_link_discord_ids', {
                0: link.identity.externalUserId,
                1: localize('com_ui_discord_binding_server_named', {
                  0: link.identity.guildId,
                  1: link.identity.applicationId,
                }),
              })}
            </p>
          </CollapsibleContent>
        </Collapsible>
      )}
      <p className="text-text-secondary text-sm">{localize('com_ui_discord_dm_code_help')}</p>
      {issue.isError && (
        <Notice message={localize(discordErrorLabel(issue.error, 'write', dmOverrides))} />
      )}
      {expired && (
        <Alert variant="warning" role="status">
          {localize('com_ui_discord_dm_code_expired')}
        </Alert>
      )}
      {code && (
        <div role="status" className="space-y-2">
          <Label htmlFor={`${id}-code`}>{localize('com_ui_discord_dm_code')}</Label>
          <div className="flex items-center gap-2">
            <Input
              ref={codeInput}
              id={`${id}-code`}
              value={code.code}
              readOnly
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1"
              onFocus={(event) => event.currentTarget.select()}
              aria-describedby={`${id}-expires`}
            />
            <CopyButton
              isCopied={copied}
              iconOnly
              label={localize('com_ui_discord_dm_copy_code')}
              onClick={() => {
                setCopied(false);
                setCopyFailed(!copyCode(setCopied));
              }}
            />
          </div>
          <p id={`${id}-expires`} className="text-text-secondary text-xs">
            {localize('com_ui_discord_dm_expires', {
              0: new Date(code.expiresAtMs).toLocaleString(),
            })}
          </p>
          {copied && (
            <span role="status" className="sr-only">
              {localize('com_ui_copied')}
            </span>
          )}
          {copyFailed && (
            <Alert variant="warning">{localize('com_ui_channel_handoff_copy_failed')}</Alert>
          )}
        </div>
      )}
      {!code && (
        <Button
          type="button"
          variant="submit"
          disabled={issue.isLoading}
          aria-busy={issue.isLoading}
          onClick={() => issue.mutate()}
        >
          {issue.isLoading && <Spinner className="size-4" />}
          {localize('com_ui_discord_dm_generate')}
        </Button>
      )}
    </div>
  );
}

function Selections({ principalKey, covered }: { principalKey: string; covered: boolean }) {
  const localize = useLocalize();
  const id = useId();
  const client = useQueryClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const failedNext = useRef(false);
  const [editor, setEditor] = useAtom(editorAtom);
  const [confirm, setConfirm] = useAtom(confirmAtom);
  const key = [QueryKeys.discordDmSelections, principalKey];
  const busy = useIsMutating({ mutationKey: [MutationKeys.discordDmSelections, principalKey] }) > 0;
  const selections = useInfiniteQuery(
    key,
    async ({ pageParam }: { pageParam?: string }) => {
      try {
        const page = await dataService.listDiscordDmSelections(pageParam);
        failedNext.current = false;
        return page;
      } catch (error) {
        failedNext.current = Boolean(pageParam);
        throw error;
      }
    },
    { enabled: !busy, retry: false, cacheTime: 0, getNextPageParam: (page) => page.next },
  );
  const links = useQuery(
    [QueryKeys.channelLinks, principalKey],
    () => dataService.channelIdentityClient.list(),
    { retry: false, cacheTime: 0, enabled: !busy },
  );
  const hostNotice = useManagementUnreachable(principalKey, covered);
  const cancelReads = () => client.cancelQueries(key);
  const revoke = useMutation({
    mutationKey: [MutationKeys.discordDmSelections, principalKey, 'revoke'],
    mutationFn: (selection: DiscordDmSelectionView) =>
      dataService.revokeDiscordDmSelection({
        selectionId: selection.selectionId,
        revision: selection.revision,
      }),
    retry: false,
    onMutate: cancelReads,
    onError: cancelReads,
    onSuccess: () => setConfirm(null),
    onSettled: async () => {
      await cancelReads();
      await client.invalidateQueries(key);
    },
  });
  const enabled = selections.data?.pages[0]?.enabled === true && !selections.isError;
  const active = links.isError
    ? []
    : (links.data?.filter(
        (link) => link.identity.provider === 'discord' && link.state === 'active',
      ) ?? []);
  const rows = selections.data?.pages.flatMap((page) => page.selections) ?? [];
  const restoreFocus = (event: Event) => {
    event.preventDefault();
    if (trigger.current?.isConnected) trigger.current.focus();
    else heading.current?.focus();
  };
  // Nothing to show or revoke while new selections are off: stay out of the way.
  // Render nothing until there is something to show, so the section never flashes in and out.
  if (selections.isLoading || links.isLoading) return null;
  // One cause, one notice: the dialog's notice already says the server cannot be reached.
  const selectionsError = selections.isError && !(hostNotice && isUnreachable(selections.error));
  const linksError = enabled && links.isError && !(hostNotice && isUnreachable(links.error));
  if (hostNotice && selections.isError && !selectionsError) return null;
  if (selections.isSuccess && !enabled && rows.length === 0) return null;
  // Without a confirmed Discord link there is nothing to choose yet; linking happens in Discord.
  if (selections.isSuccess && links.isSuccess && active.length === 0 && rows.length === 0)
    return null;
  return (
    <section className="space-y-3" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} ref={heading} tabIndex={-1} className="text-sm font-semibold">
        {localize('com_ui_discord_dm_title')}
      </h3>
      <p className="text-text-secondary text-sm">{localize('com_ui_discord_dm_description')}</p>
      {(selectionsError || linksError) && (
        <Notice
          message={localize(
            discordErrorLabel(
              selectionsError ? selections.error : links.error,
              'read',
              dmOverrides,
            ),
          )}
          action={localize('com_ui_retry')}
          disabled={busy || selections.isFetching || links.isFetching}
          onAction={() => {
            if (selections.isError)
              void (failedNext.current ? selections.fetchNextPage() : selections.refetch());
            if (links.isError) void links.refetch();
          }}
        />
      )}
      {selections.data && !enabled && !selections.isError && (
        <p role="status" className="text-text-secondary text-sm">
          {localize('com_ui_discord_dm_disabled')}
        </p>
      )}
      {enabled && links.isSuccess && active.length === 0 && (
        <p className="text-text-secondary text-sm">{localize('com_ui_discord_dm_link_first')}</p>
      )}
      {(enabled && active.length > 0) || rows.length > 0 ? (
        <div className="border-border-light divide-border-light divide-y rounded-lg border px-3">
          {enabled &&
            active.map((link) => {
              const server =
                link.identity.provider === 'discord'
                  ? localize('com_ui_discord_binding_server_named', {
                      0: link.identity.guildId,
                      1: link.identity.applicationId,
                    })
                  : '';
              return (
                <Row
                  key={link.linkId}
                  name={<LinkAgentName agentId={link.identity.agentId} />}
                  chip={<Chip tone="success">{localize('com_ui_channel_link_active')}</Chip>}
                  detail={
                    <p className="text-text-secondary text-xs break-all">
                      {localize('com_ui_channel_link_discord_ids', {
                        0: link.identity.externalUserId,
                        1: server,
                      })}
                    </p>
                  }
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      aria-label={localize('com_ui_discord_dm_select_for', {
                        0: link.identity.agentId,
                        1: link.identity.externalUserId,
                        2: server,
                      })}
                      onClick={(event) => {
                        trigger.current = event.currentTarget;
                        setEditor(link);
                      }}
                    >
                      {localize('com_ui_discord_dm_select')}
                    </Button>
                  }
                />
              );
            })}
          {rows.map((selection) => (
            <Row
              key={selection.selectionId}
              name={<LinkAgentName agentId={selection.agentId} />}
              chip={<Chip tone={tones[selection.state]}>{localize(states[selection.state])}</Chip>}
              detail={
                <>
                  <p className="text-text-secondary text-xs break-all">
                    {localize('com_ui_discord_dm_destination', { 0: selection.dmChannelId })}
                  </p>
                  <p className="text-text-secondary text-xs">
                    {localize('com_ui_discord_dm_expires', {
                      0: new Date(selection.expiresAtMs).toLocaleString(),
                    })}
                  </p>
                </>
              }
              action={
                selection.state !== 'revoked' && (
                  <TooltipAnchor
                    description={localize('com_ui_discord_dm_revoke')}
                    render={
                      <IconButton
                        label={localize('com_ui_discord_dm_revoke_for', {
                          0: selection.agentId,
                          1: selection.dmChannelId,
                        })}
                        variant="ghost"
                        size="sm"
                        shape="control"
                        disabled={busy}
                        onClick={(event) => {
                          trigger.current = event.currentTarget;
                          revoke.reset();
                          setConfirm(selection);
                        }}
                      >
                        <Link2Off className="size-4" aria-hidden="true" />
                      </IconButton>
                    }
                  />
                )
              }
            />
          ))}
        </div>
      ) : null}
      {selections.hasNextPage && (
        <Button
          type="button"
          variant="outline"
          disabled={busy || selections.isFetching}
          onClick={() => void selections.fetchNextPage()}
        >
          {localize('com_ui_load_more')}
        </Button>
      )}
      <OGDialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
        triggerRef={trigger}
      >
        <OGDialogTemplate
          title={localize('com_ui_discord_dm_select')}
          description={localize('com_ui_discord_dm_confirmation')}
          className="max-w-md"
          onCloseAutoFocus={restoreFocus}
          main={
            editor ? (
              <Provider key={`${editor.linkId}:${editor.revision}`}>
                <Code link={editor} principalKey={principalKey} />
              </Provider>
            ) : null
          }
        />
      </OGDialog>
      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !revoke.isLoading) setConfirm(null);
        }}
      >
        <AlertDialogContent className="w-11/12 max-w-md" onCloseAutoFocus={restoreFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle>{localize('com_ui_discord_dm_revoke')}</AlertDialogTitle>
            <AlertDialogDescription>
              {localize('com_ui_discord_dm_revoke_help')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {revoke.isError && (
            <Notice message={localize(discordErrorLabel(revoke.error, 'write', dmOverrides))} />
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoke.isLoading}>
              {localize('com_ui_cancel')}
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={!confirm || revoke.isLoading}
              aria-busy={revoke.isLoading}
              onClick={() => {
                if (confirm) revoke.mutate(confirm);
              }}
            >
              {localize('com_ui_discord_dm_revoke')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
