import { useEffect, useId, useState, useRef } from 'react';
import { CopyButton, useCopyCode } from '@librechat/chat/components';
import { Button, Spinner, SlackIcon, DiscordIcon } from '@librechat/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, TriangleAlert, ArrowRight, ChevronDown, ExternalLink } from 'lucide-react';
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
import { discordAuthorizeURL, withBasePath } from '~/utils/redirect';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import { Picture } from '~/components/Nav/Settings/Place';
import { failedRead, useReload } from '~/utils/reload';
import Logo from '~/components/Brand/Logo';
import { useLocalize } from '~/hooks';
import LinkLayout from './LinkLayout';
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

/** A Discord ticket this browser accepted whose OAuth identity proof did not finish. */
export function resumable(view: ChannelConsentView): boolean {
  return view.state === 'accepted' && 'authMode' in view && view.authMode === 'oauth';
}

const fatalErrors: ChannelIdentityError[] = ['invalid_ticket', 'expired', 'revoked', 'forbidden'];

interface LinkProps {
  api: ChannelIdentityClient;
  accountLabel: string;
  avatar?: string;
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
  avatar,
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
  /** A failed reload leaves the page as it is, unless it says the ticket is gone. */
  const failed = failedRead(preview);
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
  const handle =
    proof?.actorHandle?.replace(/^@/, '') || sanitizeSlackActorHandle(slackView?.actorHandle);
  const name = handle ? '@' + handle : slackView?.actorName?.trim();
  const actor = name?.replace(/^@/, '') === slack?.externalUserId ? undefined : name;
  const code = modal && accepted && !unusable ? proof.pin : undefined;
  const account =
    proof?.accountLabel ?? (discord ? '' : accountLabel || localize('com_ui_channel_link_account'));
  const workspace =
    proof?.workspaceName && proof.channelName
      ? localize('com_ui_discord_link_destination', {
          0: proof.workspaceName,
          1: proof.channelName,
        })
      : (proof?.workspaceName ?? slackView?.workspaceName);
  let place = workspace === slack?.teamId ? undefined : workspace;
  if (discord && !place) place = localize('com_ui_channel_links_server_unavailable');
  if (slack && !workspaceScoped)
    place = agentLabel || localize('com_ui_channel_link_agent_fallback');
  const unnamed = slack && !actor && !place;
  let title: TranslationKeys = discord
    ? 'com_ui_discord_consent_title'
    : 'com_ui_channel_link_title';
  if (error === 'already_linked') title = 'com_ui_channel_link_exists_title';
  else if (
    discord &&
    (error === 'expired' || timedOut || data?.state === 'expired' || (!ticket && expiredDiscord))
  )
    title = 'com_ui_discord_link_expired_title';
  else if (unusable) title = 'com_ui_channel_link_unusable_title';
  else if (active)
    title = discord
      ? 'com_ui_discord_link_result_title_linked'
      : 'com_ui_channel_link_connected_title';
  else if (code) title = 'com_ui_discord_pin_code';
  else if ((accepted && !discord) || error === 'confirmation_required')
    title = 'com_ui_channel_link_finish_title';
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
  const reauthenticate = error === 'reauthenticate';
  let verifyLabel: TranslationKeys = 'com_ui_channel_link_accept';
  if (resume) verifyLabel = 'com_ui_discord_link_continue';
  else if (proof?.authMode === 'oauth') verifyLabel = 'com_ui_discord_link_verify';
  else if (modal) verifyLabel = 'com_ui_discord_pin_approve';
  const retryable =
    !reauthenticate &&
    (failed ||
      acceptFailed ||
      Boolean(mutationError) ||
      error === 'changed' ||
      error === 'unavailable');

  let problem: TranslationKeys | undefined;
  if (discord && unusable && error !== 'forbidden') problem = 'com_ui_discord_consent_expired';
  else if (!ticket) problem = 'com_ui_channel_link_invalid';
  else if (error) problem = linkErrorKeys[error];
  else if (failed || acceptFailed) problem = 'com_ui_channel_link_error';
  else if (timedOut || data?.state === 'expired') problem = 'com_ui_channel_link_expired';
  else if (data?.state === 'revoked') problem = 'com_ui_channel_link_revoked';
  else if (data?.state === 'unavailable') problem = 'com_ui_channel_link_unavailable';

  const heading = useRef<HTMLHeadingElement>(null);
  const submitted = useRef(false);
  // Acceptance can advance the page before the follow-up read settles.
  useEffect(() => {
    if (!submitted.current || (!nextStep && !problem)) return;
    submitted.current = false;
    heading.current?.focus();
  }, [nextStep, problem]);

  if (ticket && Boolean(principalKey) && enabled && preview.isLoading) {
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
    <LinkLayout appTitle={appTitle} titleId={code ? undefined : `${id}-title`}>
      <div className="space-y-5">
        {data && !unusable && !failed && error !== 'already_linked' && !(modal && nextStep) && (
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
              {nextStep && <span className="sr-only">, {localize('com_ui_done')}</span>}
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
              {active && <span className="sr-only">, {localize('com_ui_done')}</span>}
            </li>
          </ol>
        )}

        <h1
          ref={heading}
          tabIndex={-1}
          id={`${id}-title`}
          aria-describedby={problem ? `${id}-problem` : undefined}
          className="text-2xl font-semibold tracking-tight text-balance focus:outline-none"
        >
          {localize(title)}
        </h1>
        {!unusable && unnamed && (
          <p className="[overflow-wrap:anywhere]">
            {localize('com_ui_channel_link_unknown', { 0: account })}
          </p>
        )}
        {!unusable && data && !unnamed && !code && (
          <div className="flex flex-wrap items-start gap-2 font-medium [overflow-wrap:anywhere] max-sm:text-xs max-sm:leading-6">
            <span className="flex min-w-0 items-start gap-2 max-sm:gap-1">
              <Picture
                compact
                name={account}
                avatar={discord ? undefined : avatar}
                fallback={<Logo className="size-6 shrink-0" alt={appTitle} />}
              />
              <bdi>{account}</bdi>
            </span>
            <span className="flex min-w-0 items-start gap-2 max-sm:gap-1">
              <ArrowRight
                className="text-text-secondary mt-1 size-4 shrink-0 rtl:rotate-180"
                aria-hidden="true"
              />
              {discord ? (
                <DiscordIcon className="size-6 shrink-0" aria-hidden="true" />
              ) : (
                <SlackIcon className="size-6 shrink-0" aria-hidden="true" />
              )}
              <span>
                <bdi>
                  {actor ||
                    localize(
                      discord ? 'com_ui_discord_link_handle' : 'com_ui_channel_link_slack_account',
                    )}
                </bdi>
                {place && (
                  <span className="text-text-secondary font-normal">
                    {' '}
                    {discord && !workspace
                      ? '·'
                      : localize(
                          discord || workspaceScoped
                            ? 'com_ui_channel_link_in'
                            : 'com_ui_channel_link_with',
                        )}{' '}
                    <bdi>{place}</bdi>
                  </span>
                )}
              </span>
            </span>
          </div>
        )}
        {!unusable && !problem && data?.state === 'pending' && (
          <div className="space-y-2">
            {slack && !actor && place && (
              <p>{localize('com_ui_channel_link_unknown', { 0: account })}</p>
            )}
            {!handle && actor && <p>{localize('com_ui_channel_link_slack_name', { 0: actor })}</p>}
            {slackView?.emailMatches === false && (
              <p className="text-status-warning flex items-start gap-2 font-medium">
                <TriangleAlert className="mt-1 size-4 shrink-0" aria-hidden="true" />
                {localize('com_ui_channel_link_slack_email_differs')}
              </p>
            )}
            <p>
              {localize(
                discord ? 'com_ui_discord_pin_caution' : 'com_ui_channel_link_slack_caution',
              )}
            </p>
            {slackView?.hasPendingPrompt && (
              <p>{localize('com_ui_channel_link_workspace_description_replay')}</p>
            )}
            {discord && (
              <p className="text-text-secondary">
                {localize(
                  modal ? 'com_ui_discord_pin_disclosure' : 'com_ui_discord_consent_disclosure',
                )}
              </p>
            )}
          </div>
        )}
        {problem &&
          (error === 'already_linked' || error === 'confirmation_required' ? (
            <p id={`${id}-problem`} role="status">
              {localize(problem)}
            </p>
          ) : (
            <ErrorMessage>
              {discord && (error === 'revoked' || data?.state === 'revoked') && (
                <span>{localize('com_ui_channel_link_revoked')} </span>
              )}
              <span id={`${id}-problem`}>{localize(problem)}</span>
            </ErrorMessage>
          ))}
        {code && (
          <section role="status" className="space-y-3 py-2 text-center">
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
            <p>{localize('com_ui_discord_pin_ready')}</p>
            <p className="text-text-secondary text-sm leading-6">
              {localize('com_ui_discord_pin_instructions')}
            </p>
          </section>
        )}
        {accepted && !acceptFailed && !code && !resume && (
          <p role="status">{localize(confirmAlertKey)}</p>
        )}
        {active && (
          <p role="status">
            {localize(
              discord
                ? 'com_ui_discord_link_result_linked'
                : 'com_ui_channel_link_connected_description',
            )}
          </p>
        )}
        {resume && !acceptFailed && <p role="status">{localize('com_ui_discord_link_resume')}</p>}
        <div className="flex flex-wrap justify-end gap-2 empty:hidden">
          {!unusable && !problem && (data?.state === 'pending' || resume) && (
            <Button
              type="button"
              variant="submit"
              disabled={
                !enabled ||
                failed ||
                accept.isLoading ||
                redirecting ||
                Boolean(mutationError) ||
                accept.isError ||
                data.expiresAtMs <= Date.now()
              }
              onClick={() => {
                submitted.current = true;
                accept.mutate();
              }}
            >
              {(accept.isLoading || redirecting) && <Spinner className="size-4" />}
              {localize(verifyLabel)}
              {proof?.authMode === 'oauth' && (
                <ExternalLink className="size-4" aria-hidden="true" />
              )}
            </Button>
          )}
          {reauthenticate && onReauthenticate && (
            <Button type="button" variant="submit" onClick={onReauthenticate}>
              {localize('com_auth_session_check_sign_in_again')}
            </Button>
          )}
          {canReturnToSlack && slackReturnHref && (
            <Button variant="submit" asChild>
              <a href={slackReturnHref}>
                {localize('com_ui_channel_link_open_slack')}
                <ExternalLink className="size-4" aria-hidden="true" />
              </a>
            </Button>
          )}
          {(unusable || error === 'already_linked') && (
            <Button asChild variant="outline">
              <a href={withBasePath('/')}>{localize('com_ui_channel_link_go_home')}</a>
            </Button>
          )}
          {retryable && !unusable && error !== 'already_linked' && (
            <Button
              type="button"
              variant="submit"
              disabled={!enabled || accept.isLoading}
              onClick={() => {
                accept.reset();
                void preview.refetch();
              }}
            >
              {localize('com_ui_retry')}
            </Button>
          )}
        </div>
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
                  <dd className="text-text-primary mt-1 font-mono break-all">{slack.agentId}</dd>
                </div>
              )}
            </dl>
            <div className="text-text-secondary mt-3 space-y-1 text-xs leading-5">
              {slackView.emailMatches && (
                <p>{localize('com_ui_channel_link_slack_email_matches')}</p>
              )}
              <p>{localize('com_ui_channel_link_boundary')}</p>
            </div>
          </details>
        )}
      </div>
      {!unusable && data && (
        <p className="text-text-secondary mt-3 text-xs leading-5">
          {localize('com_ui_channel_link_unlink')}
        </p>
      )}
    </LinkLayout>
  );
}
