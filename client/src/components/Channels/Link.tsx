import { useEffect, useId, useState, useRef } from 'react';
import { CopyButton, useCopyCode } from '@librechat/chat/components';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, ErrorCard, Spinner, ThemeSelector } from '@librechat/client';
import {
  Bot,
  Hash,
  Check,
  AtSign,
  UserRound,
  ShieldCheck,
  ChevronDown,
  ExternalLink,
} from 'lucide-react';
import {
  MutationKeys,
  QueryKeys,
  isSlackConversationId,
  sanitizeSlackActorHandle,
} from 'librechat-data-provider';
import type {
  ChannelIdentityClient,
  ChannelIdentityError,
  ChannelIdentityResult,
  ChannelConsentView,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { discordAuthorizeURL, withBasePath } from '~/utils/redirect';
import { failedRead, useReload } from '~/utils/reload';
import Logo from '~/components/Brand/Logo';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export const linkErrorKeys: Record<ChannelIdentityError, TranslationKeys> = {
  invalid_ticket: 'com_ui_channel_link_invalid',
  expired: 'com_ui_channel_link_expired',
  changed: 'com_ui_channel_link_changed',
  forbidden: 'com_ui_channel_link_forbidden',
  already_linked: 'com_ui_channel_link_exists',
  confirmation_required: 'com_ui_channel_link_confirm_slack',
  revoked: 'com_ui_channel_link_revoked',
  reauthenticate: 'com_ui_discord_link_reauthenticate',
  unavailable: 'com_ui_channel_link_error',
};

const pageCopy = {
  pending: {
    title: 'com_ui_channel_link_title',
    description: 'com_ui_channel_link_description',
  },
  accepted: {
    title: 'com_ui_channel_link_finish_title',
    description: 'com_ui_channel_link_finish_description',
  },
  active: {
    title: 'com_ui_channel_link_connected_title',
    description: 'com_ui_channel_link_connected_description',
  },
  unusable: {
    title: 'com_ui_channel_link_unusable_title',
    description: 'com_ui_channel_link_unusable_description',
  },
} as const;

/** A Discord ticket this browser accepted whose OAuth identity proof did not finish. */
export function resumable(view: ChannelConsentView): boolean {
  return view.state === 'accepted' && 'authMode' in view && view.authMode === 'oauth';
}

const fatalErrors: ChannelIdentityError[] = ['invalid_ticket', 'expired', 'revoked', 'forbidden'];

interface LinkProps {
  api: ChannelIdentityClient;
  accountLabel: string;
  agentLabel?: string;
  appTitle?: string;
  principalKey: string;
  ticket?: string;
  expiredDiscord?: boolean;
  enabled?: boolean;
  onTicketResult?: (result: ChannelIdentityResult<ChannelConsentView>) => void;
  /** Signs the user in again while the host keeps the ticket for the return. */
  onReauthenticate?: () => void;
}
/** The host owns session and policy readiness; tickets never become query-key material. */
export default function Link(props: LinkProps) {
  return <OwnedLink key={JSON.stringify([props.principalKey, props.ticket])} {...props} />;
}
function OwnedLink({
  api,
  accountLabel,
  agentLabel,
  appTitle = 'LibreChat',
  principalKey,
  ticket: suppliedTicket,
  expiredDiscord = false,
  onTicketResult,
  onReauthenticate,
  enabled = true,
}: LinkProps) {
  const localize = useLocalize();
  const id = useId();
  const queryClient = useQueryClient();
  const inFlight = useRef(false);
  const [redirecting, setRedirecting] = useState(false);
  const codeRef = useRef<HTMLParagraphElement>(null);
  const pin = useCopyCode(codeRef);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const key = [QueryKeys.channelLinkTicket, principalKey, id];
  const [ticket] = useState(() => suppliedTicket ?? window.location.hash.slice(1));
  useEffect(() => {
    if (suppliedTicket == null && window.location.hash) {
      window.history.replaceState(
        window.history.state,
        '',
        `${window.location.pathname}${window.location.search}`,
      );
    }
  }, [suppliedTicket]);
  const preview = useQuery(key, () => api.preview(ticket), {
    enabled: ticket.length > 0 && Boolean(principalKey) && enabled,
    retry: false,
    cacheTime: 0,
  });
  const previewFailure = useQueryFailure(preview, JSON.stringify([principalKey, ticket]));
  /** A failed reload leaves the page as it is, unless it says the ticket is gone. */
  const failed = failedRead(preview) || (previewFailure != null && preview.data === undefined);
  const reload = useReload(preview);
  const accept = useMutation({
    mutationKey: [MutationKeys.channelLinkTicket, principalKey, id],
    cacheTime: 0,
    mutationFn: async () => {
      const shown = preview.data;
      if (!mounted.current || !enabled || inFlight.current || !shown?.ok)
        throw new Error('Channel link preview is unavailable');
      inFlight.current = true;
      try {
        /* The button stays as it is through a reload, so a click waits for that answer. */
        const latest = await reload();
        if (
          !mounted.current ||
          !latest.ok ||
          latest.value.revision !== shown.value.revision ||
          !(latest.value.state === 'pending' || resumable(latest.value)) ||
          latest.value.expiresAtMs <= Date.now()
        )
          throw new Error('Channel link preview is unavailable');
        const result = await api.accept({ ticket, expectedRevision: shown.value.revision });
        if (result.ok && 'nextStep' in result.value && result.value.nextStep === 'oauth_redirect') {
          const target = discordAuthorizeURL(result.value.redirectUrl);
          if (!target) throw new Error('Invalid Discord authorization URL');
          return { ...result, target };
        }
        return result;
      } finally {
        inFlight.current = false;
      }
    },
    onSuccess: async (result) => {
      if (!mounted.current) return;
      if ('target' in result) {
        setRedirecting(true);
        window.location.assign(result.target);
        return;
      }
      await queryClient.cancelQueries(key);
      if (!mounted.current) return;
      const current = queryClient.getQueryData<ChannelIdentityResult<ChannelConsentView>>(key);
      if (result.ok && current?.ok && current.value.state === 'pending') {
        queryClient.setQueryData(key, result);
      }
      await preview.refetch();
    },
    onError: async () => {
      if (!mounted.current) return;
      await queryClient.cancelQueries(key);
      if (!mounted.current) return;
      await preview.refetch();
    },
  });
  const { refetch } = preview;
  /** Back from Discord's screen restores this page from the cache with the redirect still set. */
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setRedirecting(false);
      void refetch();
    };
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, [refetch]);
  const result = preview.data;
  useEffect(() => {
    if (result) onTicketResult?.(result);
  }, [result, onTicketResult]);
  const data = result?.ok ? result.value : undefined;
  /** An accepted Discord ticket whose identity proof was cancelled or failed can be proved again. */
  const resume = data != null && resumable(data);
  const mutationError =
    (data?.state === 'pending' || resume) && accept.data && !accept.data.ok
      ? accept.data.error.code
      : undefined;
  const error = result && !result.ok ? result.error.code : mutationError;
  const discord = ticket.startsWith('discord.') || (!ticket && expiredDiscord);
  const proof = data && 'authMode' in data ? data : undefined;
  /** Modal mode proves the Discord account inside Discord with a code shown only here. */
  const modal = proof?.authMode === 'modal_pin';
  const accepted = data?.state === 'accepted';
  const active = data?.state === 'active';
  const nextStep = accepted || active;
  const timedOut = data?.state === 'pending' && data.expiresAtMs <= Date.now();
  /** A link that can never complete: say so instead of presenting the connect flow. */
  const unusable =
    !ticket ||
    timedOut ||
    data?.state === 'expired' ||
    data?.state === 'revoked' ||
    data?.state === 'unavailable' ||
    (error != null && fatalErrors.includes(error));
  const slackView = data && 'identity' in data ? data : undefined;
  const slack = slackView?.identity;
  const workspaceScoped = slackView?.scope === 'workspace';
  const slackHandle = sanitizeSlackActorHandle(slackView?.actorHandle);
  const actorName = slackHandle ? undefined : slackView?.actorName;
  const emailMatches = slackView?.emailMatches;
  let copy: { title: TranslationKeys; description: TranslationKeys } = pageCopy.pending;
  if (unusable) copy = pageCopy.unusable;
  else if (accepted || active) copy = pageCopy[data.state];
  else if (workspaceScoped) {
    copy = {
      title: 'com_ui_channel_link_title',
      description: slackView.hasPendingPrompt
        ? 'com_ui_channel_link_workspace_description_replay'
        : 'com_ui_channel_link_workspace_description',
    };
  }
  const linked = {
    title: 'com_ui_discord_link_result_title_linked' as const,
    description: 'com_ui_discord_link_result_linked' as const,
  };
  const waiting = active
    ? linked
    : {
        title: 'com_ui_discord_consent_title' as const,
        description: modal
          ? ('com_ui_discord_pin_disclosure' as const)
          : ('com_ui_discord_consent_disclosure' as const),
      };
  const discordCopy = unusable
    ? { title: pageCopy.unusable.title, description: 'com_ui_discord_consent_expired' as const }
    : waiting;
  const code = modal && accepted && !unusable ? proof.pin : undefined;
  const destination =
    proof?.workspaceName && proof.channelName
      ? localize('com_ui_discord_link_destination', {
          0: proof.workspaceName,
          1: proof.channelName,
        })
      : (proof?.workspaceName ?? localize('com_ui_channel_links_server_unavailable'));
  let display: { title: TranslationKeys; description: TranslationKeys } = discord
    ? discordCopy
    : copy;
  if (code) display = { title: 'com_ui_discord_pin_code', description: 'com_ui_discord_pin_ready' };
  let step: TranslationKeys = 'com_ui_channel_link_step_slack';
  if (discord) step = modal ? 'com_ui_discord_pin_step' : 'com_ui_discord_consent_step';
  let confirmAlertKey: TranslationKeys = 'com_ui_channel_link_confirm_slack';
  if (discord) confirmAlertKey = 'com_ui_discord_consent_confirm';
  else if (slackView?.hasPendingPrompt)
    confirmAlertKey = 'com_ui_channel_link_confirm_slack_replay';
  let slackReturnHref: string | undefined;
  if (slack) {
    slackReturnHref = isSlackConversationId(slackView.originExternalChannelId)
      ? `slack://channel?team=${encodeURIComponent(slack.teamId)}&id=${encodeURIComponent(slackView.originExternalChannelId)}`
      : `slack://open?team=${encodeURIComponent(slack.teamId)}`;
  }
  const canReturnToSlack = Boolean(slackReturnHref) && nextStep && !error && !failed;
  const acceptFailed = accept.isError && (data?.state === 'pending' || discord);
  const reauthenticate = mutationError === 'reauthenticate';
  let verifyLabel: TranslationKeys = 'com_ui_channel_link_accept';
  if (resume) verifyLabel = 'com_ui_discord_link_continue';
  else if (proof?.authMode === 'oauth') verifyLabel = 'com_ui_discord_link_verify';
  else if (modal) verifyLabel = 'com_ui_discord_pin_approve';
  const retryableError =
    !failed && !reauthenticate && (Boolean(mutationError) || error === 'changed');
  const retryPreviewAction = {
    label: localize('com_ui_retry'),
    disabled: !enabled || accept.isLoading,
    'aria-busy': preview.isFetching,
    onClick: () => {
      accept.reset();
      void preview.refetch({ cancelRefetch: false });
    },
  };

  if (ticket && Boolean(principalKey) && enabled && preview.isLoading && !failed) {
    return (
      <main
        key="loading"
        className="bg-surface-primary text-text-secondary flex min-h-screen items-center justify-center p-6 text-sm"
      >
        <div role="status" className="flex items-center gap-2">
          <Spinner className="size-4" />
          <span>{localize('com_ui_channel_link_loading')}</span>
        </div>
      </main>
    );
  }

  return (
    <main
      className="bg-surface-primary text-text-primary flex min-h-screen flex-col items-center justify-center px-4 py-8"
      aria-labelledby={`${id}-title`}
    >
      <div className="w-full max-w-lg">
        <div className="mb-6 flex items-center justify-center gap-2.5">
          <Logo className="size-7" alt="" />
          <span className="text-lg font-semibold">{appTitle}</span>
        </div>
        <section className="border-border-light bg-surface-secondary overflow-hidden rounded-2xl border shadow-sm">
          <div className="space-y-5 p-6 sm:p-7">
            {!unusable && !(modal && nextStep) && (
              <ol
                className="text-text-secondary flex items-center gap-3 text-xs font-medium"
                aria-label={localize('com_ui_channel_link_steps')}
              >
                <li
                  className="aria-[current=step]:text-text-primary flex items-center gap-2"
                  aria-current={!nextStep ? 'step' : undefined}
                >
                  <span
                    className={cn(
                      'flex size-6 shrink-0 items-center justify-center rounded-full',
                      nextStep
                        ? 'bg-surface-tertiary text-text-primary'
                        : 'bg-button-primary text-text-inverted',
                    )}
                  >
                    {nextStep ? <Check className="size-3.5" aria-hidden="true" /> : '1'}
                  </span>
                  {localize('com_ui_channel_link_step_account')}
                </li>
                <li
                  className="aria-[current=step]:text-text-primary flex flex-1 items-center gap-2"
                  aria-current={accepted ? 'step' : undefined}
                >
                  <span className="bg-border-light me-1 h-px flex-1" aria-hidden="true" />
                  <span
                    className={cn(
                      'flex size-6 shrink-0 items-center justify-center rounded-full',
                      accepted
                        ? 'bg-button-primary text-text-inverted'
                        : 'bg-surface-tertiary text-text-primary',
                    )}
                  >
                    {active ? <Check className="size-3.5" aria-hidden="true" /> : '2'}
                  </span>
                  {localize(step)}
                </li>
              </ol>
            )}

            <header className="space-y-3">
              <h1 id={`${id}-title`} className="text-2xl font-semibold tracking-tight text-balance">
                {localize(display.title)}
              </h1>
              <p
                role={discord && unusable ? 'alert' : undefined}
                className="text-text-secondary text-sm leading-6"
              >
                {localize(display.description)}
              </p>
            </header>

            {modal && !nextStep && !unusable && (
              <div className="space-y-3">
                <div className="flex gap-3">
                  <AtSign className="text-text-secondary mt-1 size-4 shrink-0" aria-hidden="true" />
                  <p className="text-base leading-6 font-medium text-pretty [overflow-wrap:anywhere]">
                    {proof.actorHandle
                      ? localize('com_ui_discord_pin_request', {
                          0: proof.actorHandle.replace(/^@/, ''),
                          1: destination,
                          2: proof.accountLabel,
                        })
                      : localize('com_ui_discord_pin_request_unknown', {
                          0: destination,
                          1: proof.accountLabel,
                        })}
                  </p>
                </div>
                {data?.state === 'pending' && (
                  <Alert variant="warning">{localize('com_ui_discord_pin_caution')}</Alert>
                )}
              </div>
            )}

            {!unusable && (!discord || data?.accountLabel) && !modal && (
              <div className="flex flex-col gap-4">
                <div className="flex items-center gap-3">
                  <UserRound className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-text-secondary text-xs">
                      {localize('com_ui_channel_link_account')}
                    </p>
                    <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                      {discord ? data?.accountLabel : accountLabel}
                    </p>
                  </div>
                </div>
                {slack && (
                  <div className="flex items-center gap-3">
                    <AtSign className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-text-secondary text-xs">
                        {localize('com_ui_channel_link_slack_account')}
                      </p>
                      <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                        {localize('com_ui_channel_link_slack_identity', {
                          0: slack.externalUserId,
                          1: slack.teamId,
                        })}
                      </p>
                      {actorName && (
                        <p className="text-text-secondary mt-0.5 text-xs [overflow-wrap:anywhere]">
                          {localize('com_ui_channel_link_slack_name', { 0: actorName })}
                        </p>
                      )}
                      {emailMatches != null && (
                        <p
                          className={cn(
                            'mt-0.5 text-xs',
                            emailMatches ? 'text-text-secondary' : 'text-text-primary font-medium',
                          )}
                        >
                          {localize(
                            emailMatches
                              ? 'com_ui_channel_link_slack_email_matches'
                              : 'com_ui_channel_link_slack_email_differs',
                          )}
                        </p>
                      )}
                    </div>
                  </div>
                )}
                {proof && (
                  <div className="flex items-center gap-3">
                    <Hash className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-text-secondary text-xs">
                        {localize('com_ui_discord_link_where')}
                      </p>
                      <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                        {destination}
                      </p>
                    </div>
                  </div>
                )}
                {proof?.actorHandle && (
                  <div className="flex items-center gap-3">
                    <AtSign className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-text-secondary text-xs">
                        {localize('com_ui_discord_link_handle')}
                      </p>
                      <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                        {'@' + proof.actorHandle.replace(/^@/, '')}
                      </p>
                    </div>
                  </div>
                )}
                {!unusable && workspaceScoped && (
                  <div className="flex items-center gap-3">
                    <Hash className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-text-secondary text-xs">
                        {localize('com_ui_channel_link_workspace')}
                      </p>
                      <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                        {slackView.workspaceName || localize('com_ui_channels_slack')}
                      </p>
                    </div>
                  </div>
                )}
                {!unusable && slack && slackHandle && (
                  <div className="flex items-center gap-3">
                    <AtSign className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-text-secondary text-xs">
                        {localize('com_ui_channel_link_handle')}
                      </p>
                      <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                        {'@' + slackHandle}
                      </p>
                    </div>
                  </div>
                )}
                {!unusable && slack && !workspaceScoped && (
                  <div className="flex items-center gap-3">
                    <Bot className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-text-secondary text-xs">
                        {localize('com_ui_channel_link_agent')}
                      </p>
                      <p className="mt-0.5 text-sm font-medium [overflow-wrap:anywhere]">
                        {agentLabel || localize('com_ui_channel_link_agent_fallback')}
                      </p>
                    </div>
                  </div>
                )}
                {slack && data?.state === 'pending' && (
                  <Alert variant="warning">{localize('com_ui_channel_link_slack_caution')}</Alert>
                )}
              </div>
            )}

            {!ticket && !discord && (
              <Alert variant="error">{localize('com_ui_channel_link_invalid')}</Alert>
            )}
            {error &&
              !(discord && (error === 'invalid_ticket' || error === 'expired')) &&
              (retryableError && !acceptFailed ? (
                <ErrorCard message={localize(linkErrorKeys[error])} action={retryPreviewAction} />
              ) : (
                <Alert variant="error">{localize(linkErrorKeys[error])}</Alert>
              ))}
            {failed && (
              <ErrorCard
                message={localize('com_ui_channel_link_load_error')}
                manualRetryFailed={previewFailure?.manualRetryFailed}
                action={retryAction(previewFailure, localize('com_ui_retry'), {
                  disabled: !enabled || accept.isLoading,
                  onClick: () => {
                    accept.reset();
                    previewFailure?.retry();
                  },
                })}
              />
            )}
            {!failed && acceptFailed && (
              <ErrorCard
                message={localize('com_ui_channel_link_error')}
                action={retryPreviewAction}
              />
            )}
            {code && (
              <section
                role="status"
                aria-labelledby={`${id}-code`}
                className="space-y-3 py-2 text-center"
              >
                <h2 id={`${id}-code`} className="sr-only">
                  {localize('com_ui_discord_pin_code')}
                </h2>
                <p
                  ref={codeRef}
                  className="font-mono text-3xl font-semibold tracking-widest break-all select-all sm:text-4xl"
                >
                  {code}
                </p>
                <div className="flex justify-center">
                  <CopyButton
                    ref={pin.buttonRef}
                    isCopied={pin.isCopied}
                    className="ms-0"
                    label={localize('com_ui_discord_pin_copy')}
                    copiedLabel={localize('com_ui_copied')}
                    onClick={pin.handleCopy}
                  />
                </div>
                <p className="text-text-secondary text-sm leading-6">
                  {localize('com_ui_discord_pin_instructions')}
                </p>
              </section>
            )}
            {accepted && !acceptFailed && !code && !resume && (
              <Alert variant="info" role="status">
                {localize(confirmAlertKey)}
              </Alert>
            )}
            {!discord && (data?.state === 'expired' || timedOut) && (
              <Alert variant="warning">{localize('com_ui_channel_link_expired')}</Alert>
            )}
            {data?.state === 'revoked' && (
              <Alert variant="neutral" role="status">
                {localize('com_ui_channel_link_revoked')}
              </Alert>
            )}
            {data?.state === 'unavailable' && (
              <Alert variant="warning" role="status">
                {localize('com_ui_channel_link_unavailable')}
              </Alert>
            )}
            {active && (
              <Alert variant="success" role="status">
                {localize('com_ui_channel_link_active')}
              </Alert>
            )}

            {resume && !acceptFailed && (
              <Alert variant="info" role="status">
                {localize('com_ui_discord_link_resume')}
              </Alert>
            )}
            {(data?.state === 'pending' || resume) && (
              <Button
                type="button"
                size="lg"
                className="w-full"
                disabled={
                  !enabled ||
                  failed ||
                  accept.isLoading ||
                  redirecting ||
                  Boolean(mutationError) ||
                  accept.isError ||
                  data.expiresAtMs <= Date.now()
                }
                onClick={() => accept.mutate()}
              >
                {(accept.isLoading || redirecting) && <Spinner className="size-4" />}
                {localize(verifyLabel)}
              </Button>
            )}
            {reauthenticate && onReauthenticate && (
              <Button type="button" size="lg" className="w-full" onClick={onReauthenticate}>
                {localize('com_auth_session_check_sign_in_again')}
              </Button>
            )}
            {canReturnToSlack && slackReturnHref && (
              <Button asChild size="lg" className="w-full">
                <a href={slackReturnHref}>
                  {localize('com_ui_channel_link_open_slack')}
                  <ExternalLink className="size-4" aria-hidden="true" />
                </a>
              </Button>
            )}
            {unusable && (
              <Button asChild size="lg" variant="outline" className="w-full">
                <a href={withBasePath('/')}>{localize('com_ui_channel_link_go_home')}</a>
              </Button>
            )}

            {!unusable && slack && (
              <details className="group">
                <summary className="text-text-secondary hover:text-text-primary focus-visible:outline-focus-control flex cursor-pointer list-none items-center justify-between gap-2 rounded-sm text-xs focus-visible:outline-2 focus-visible:outline-offset-4">
                  {localize('com_ui_channel_link_details')}
                  <ChevronDown
                    className="size-3.5 transition-transform group-open:rotate-180 motion-reduce:transition-none"
                    aria-hidden="true"
                  />
                </summary>
                <dl className="text-text-secondary mt-4 grid gap-3 text-xs">
                  <div>
                    <dt>{localize('com_ui_channel_link_workspace')}</dt>
                    <dd className="text-text-primary mt-1 font-mono break-all">{slack.teamId}</dd>
                  </div>
                  <div>
                    <dt>{localize('com_ui_channel_link_actor')}</dt>
                    <dd className="text-text-primary mt-1 font-mono break-all">
                      {slack.externalUserId}
                    </dd>
                  </div>
                  {!workspaceScoped && (
                    <div>
                      <dt>{localize('com_ui_channel_link_agent')}</dt>
                      <dd className="text-text-primary mt-1 font-mono break-all">
                        {slack.agentId}
                      </dd>
                    </div>
                  )}
                </dl>
              </details>
            )}
          </div>
          {!unusable && (
            <footer className="text-text-secondary flex gap-2.5 px-6 pb-6 text-xs leading-5 sm:px-7 sm:pb-7">
              <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <p>
                {localize(
                  discord ? 'com_ui_discord_consent_boundary' : 'com_ui_channel_link_boundary',
                )}
              </p>
            </footer>
          )}
        </section>
      </div>
      <div className="mt-6">
        <ThemeSelector returnThemeOnly />
      </div>
    </main>
  );
}
