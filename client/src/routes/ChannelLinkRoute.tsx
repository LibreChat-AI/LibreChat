import { useCallback, useEffect, useState } from 'react';
import { Button, Spinner } from '@librechat/client';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { apiBaseUrl, dataService, buildLoginRedirectUrl } from 'librechat-data-provider';
import type { ChannelIdentityResult, ChannelConsentView } from 'librechat-data-provider';
import { discardExpiredLink, fromFragment, readLinkTicket } from '~/utils/linkTicket';
import { useOwnerActionPolicy, OwnerTermsModal } from '~/hooks/useOwnerActionPolicy';
import { linkTicketKey, rememberLink, takeLink } from '~/utils/redirect';
import { useGetAgentByIdQuery } from '~/data-provider/Agents';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import Link, { resumable } from '~/components/Channels/Link';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useAuthContext, useLocalize } from '~/hooks';

const storageKey = linkTicketKey;
function initialTicket() {
  const fragment = window.location.hash.slice(1);
  if (fragment) return { pending: fromFragment(fragment), expiredDiscord: false };
  const saved = readLinkTicket();
  if (!saved.pending && new URLSearchParams(window.location.search).get('expired') === 'discord')
    return { ...saved, expiredDiscord: true };
  return saved;
}

function AuthenticatedLink({
  ticket,
  expiredDiscord,
  expiresAtMs,
  onResult,
  onForeign,
}: {
  ticket: string;
  expiredDiscord: boolean;
  expiresAtMs: number;
  onResult: (result: ChannelIdentityResult<ChannelConsentView>) => void;
  /** A different account came back from a sign-in this page started; its ticket is dropped. */
  onForeign: () => void;
}) {
  const { user, isAuthenticated, isAuthReady } = useAuthContext();
  const location = useLocation();
  const navigate = useNavigate();
  const [checked, setChecked] = useState<string>();
  const owner = user?.id ? JSON.stringify([user.tenantId ?? '_', user.id]) : undefined;
  useEffect(() => {
    if (!isAuthenticated || !user?.id || !owner) return;
    if (takeLink(user) === 'other') {
      onForeign();
      navigate('/c/new', { replace: true });
      return;
    }
    setChecked(owner);
  }, [isAuthenticated, user, owner, onForeign, navigate]);
  if (!isAuthReady) return <Loading />;
  if (!isAuthenticated)
    return (
      <Navigate
        to={buildLoginRedirectUrl(
          location.pathname,
          expiredDiscord ? '?expired=discord' : location.search,
          '',
        )}
        replace
      />
    );
  if (!user?.id || !owner || checked !== owner) return <Loading />;
  return (
    <OwnedLink
      key={JSON.stringify([owner, ticket])}
      principalKey={owner}
      accountLabel={user.name || user.email || ''}
      expiredDiscord={expiredDiscord}
      ticket={ticket}
      expiresAtMs={expiresAtMs}
      onResult={onResult}
    />
  );
}

function Loading() {
  const localize = useLocalize();
  return (
    <main className="bg-surface-primary text-text-secondary flex min-h-screen items-center justify-center px-4 text-sm">
      <div role="status" className="flex items-center justify-center gap-2">
        <Spinner className="size-4" />
        <span>{localize('com_ui_channel_link_loading')}</span>
      </div>
    </main>
  );
}

function OwnedLink({
  principalKey,
  accountLabel,
  ticket,
  expiredDiscord,
  expiresAtMs,
  onResult,
}: {
  principalKey: string;
  accountLabel: string;
  ticket: string;
  expiredDiscord: boolean;
  expiresAtMs: number;
  onResult: (result: ChannelIdentityResult<ChannelConsentView>) => void;
}) {
  const localize = useLocalize();
  const { logout, user } = useAuthContext();
  const policy = useOwnerActionPolicy();
  const [agentId, setAgentId] = useState<string>();
  const agent = useGetAgentByIdQuery(agentId, { enabled: Boolean(agentId), retry: false });
  const onTicketResult = useCallback(
    (result: ChannelIdentityResult<ChannelConsentView>) => {
      setAgentId(
        result.ok && 'identity' in result.value && result.value.scope !== 'workspace'
          ? result.value.identity.agentId
          : undefined,
      );
      onResult(result);
    },
    [onResult],
  );
  const { config, terms, requiresTerms, termsReady, policyError } = policy;
  const awaitingTerms = !policyError && requiresTerms && terms.data?.termsAccepted === false;
  let content;
  if (policyError) {
    content = (
      <main className="bg-surface-primary text-text-primary flex min-h-screen items-center justify-center px-4 py-8">
        <div className="flex w-full max-w-lg flex-col items-end gap-5">
          <ErrorMessage className="w-full">{localize('com_ui_channel_link_error')}</ErrorMessage>
          <Button
            type="button"
            variant="submit"
            disabled={config.isFetching || terms.isFetching}
            onClick={() => {
              if (config.isError) void config.refetch();
              else void terms.refetch();
            }}
          >
            {localize('com_ui_retry')}
          </Button>
        </div>
      </main>
    );
  } else if (awaitingTerms) {
    content = <main className="bg-surface-primary min-h-screen" />;
  } else if (!termsReady) {
    content = <Loading />;
  } else {
    content = (
      <Link
        api={dataService.channelIdentityClient}
        accountLabel={accountLabel}
        avatar={user?.avatar}
        agentLabel={agent.data?.name ?? undefined}
        appTitle={config.data?.appTitle}
        principalKey={principalKey}
        expiredDiscord={expiredDiscord}
        ticket={ticket}
        onTicketResult={onTicketResult}
        onReauthenticate={() => {
          // The ticket's owner is remembered for every provider, so a different account signing
          // in on this tab never inherits it. An OpenID logout can leave for the IdP and lose the
          // return path, so OpenID signs in again without a logout.
          const remembered = user ? rememberLink(user, expiresAtMs) : false;
          if (user?.provider === 'openid' && remembered) {
            window.location.assign((config.data?.serverDomain ?? apiBaseUrl()) + '/oauth/openid');
            return;
          }
          logout(buildLoginRedirectUrl('/channels/link', '', ''));
        }}
        enabled={termsReady && !policyError}
      />
    );
  }
  return (
    <>
      {content}
      <OwnerTermsModal policy={policy} />
    </>
  );
}

/** Clears the fragment before AuthContext can turn the return path into a login query. */
export default function ChannelLinkRoute() {
  const [{ pending, expiredDiscord }, setLink] = useState(initialTicket);
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!location.hash) {
      discardExpiredLink();
      return;
    }
    const next = fromFragment(location.hash.slice(1));
    setLink({ pending: next, expiredDiscord: false });
    try {
      if (next) window.sessionStorage.setItem(storageKey, JSON.stringify(next));
      else window.sessionStorage.removeItem(storageKey);
    } catch {
      /* Sign-in remains possible; blocked storage requires requesting another ticket. */
    }
    // Update both native history and router location before any auth redirect can read it.
    const query = new URLSearchParams(location.search);
    query.delete('expired');
    navigate(
      { pathname: location.pathname, search: query.toString(), hash: '' },
      { replace: true },
    );
  }, [location.hash, location.pathname, location.search, navigate]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(
      () => {
        setLink((current) =>
          current.pending?.ticket === pending.ticket
            ? { expiredDiscord: pending.ticket.startsWith('discord.') }
            : current,
        );
        try {
          const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? 'null');
          if (saved?.ticket === pending.ticket) window.sessionStorage.removeItem(storageKey);
        } catch {
          /* Tab storage may be unavailable. */
        }
      },
      Math.max(0, pending.expiresAtMs - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pending]);
  const onForeign = useCallback(() => {
    setLink({ expiredDiscord: false });
    try {
      window.sessionStorage.removeItem(storageKey);
    } catch {
      /* Tab storage may be unavailable. */
    }
  }, []);
  const onResult = useCallback(
    (result: ChannelIdentityResult<ChannelConsentView>) => {
      if (!pending) return;
      // A Discord ticket accepted here stays while it can still finish: its identity proof can be
      // retried, or its approved code is shown again after a reload.
      const coded =
        result.ok &&
        'authMode' in result.value &&
        result.value.authMode === 'modal_pin' &&
        result.value.state === 'accepted';
      const terminal = result.ok
        ? (result.value.state !== 'pending' && !resumable(result.value) && !coded) ||
          result.value.expiresAtMs <= Date.now()
        : ['invalid_ticket', 'revoked', 'expired'].includes(result.error.code);
      const expiry = result.ok ? result.value.expiresAtMs : undefined;
      const next =
        !terminal && expiry != null && Number.isSafeInteger(expiry)
          ? { ...pending, expiresAtMs: Math.min(pending.expiresAtMs, expiry) }
          : pending;
      try {
        const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? 'null');
        if (saved?.ticket === pending.ticket) {
          if (terminal) window.sessionStorage.removeItem(storageKey);
          else window.sessionStorage.setItem(storageKey, JSON.stringify(next));
        }
      } catch {
        /* An in-memory ticket remains usable without exporting it to a URL. */
      }
      const recoverable = result.ok
        ? ['expired', 'revoked', 'unavailable'].includes(result.value.state) ||
          result.value.expiresAtMs <= Date.now()
        : terminal;
      if (terminal && recoverable && pending.ticket.startsWith('discord.')) {
        setLink((current) =>
          current.pending?.ticket === pending.ticket && !current.expiredDiscord
            ? { ...current, expiredDiscord: true }
            : current,
        );
      } else if (next.expiresAtMs !== pending.expiresAtMs)
        setLink((current) =>
          current.pending?.ticket === pending.ticket ? { ...current, pending: next } : current,
        );
    },
    [pending],
  );
  useEffect(() => {
    if (pending && expiredDiscord && !location.hash && location.search !== '?expired=discord') {
      navigate({ pathname: location.pathname, search: '?expired=discord' }, { replace: true });
    }
  }, [pending, expiredDiscord, location, navigate]);
  if (location.hash) return <Loading />;
  if (!pending && expiredDiscord && location.search !== '?expired=discord') {
    return <Navigate to={{ pathname: location.pathname, search: '?expired=discord' }} replace />;
  }
  return (
    <AuthContextProvider>
      <AuthenticatedLink
        key={pending?.savedAt ?? 'absent'}
        expiredDiscord={expiredDiscord}
        ticket={pending?.ticket ?? ''}
        expiresAtMs={pending?.expiresAtMs ?? 0}
        onResult={onResult}
        onForeign={onForeign}
      />
    </AuthContextProvider>
  );
}
