import { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Spinner } from '@librechat/client';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  apiBaseUrl,
  dataService,
  channelConfigSchema,
  buildLoginRedirectUrl,
} from 'librechat-data-provider';
import type { ChannelIdentityResult, ChannelConsentView } from 'librechat-data-provider';
import { useOwnerActionPolicy, OwnerTermsModal } from '~/hooks/useOwnerActionPolicy';
import { linkTicketKey, rememberLink, takeLink } from '~/utils/redirect';
import { useGetAgentByIdQuery } from '~/data-provider/Agents';
import Link, { resumable } from '~/components/Channels/Link';
import { AuthContextProvider } from '~/hooks/AuthContext';
import { useAuthContext, useLocalize } from '~/hooks';

const ticketPattern = /^(?:discord\.)?[A-Za-z0-9_-]{43}$/;
const storageKey = linkTicketKey;
const maxAgeMs = channelConfigSchema.shape.ticketLifetimeMs.removeDefault().maxValue ?? 0;
interface PendingTicket {
  ticket: string;
  savedAt: number;
  expiresAtMs: number;
}

function fromFragment(fragment: string): PendingTicket | undefined {
  if (!ticketPattern.test(fragment)) return undefined;
  const savedAt = Date.now();
  return { ticket: fragment, savedAt, expiresAtMs: savedAt + maxAgeMs };
}

function initialTicket(): PendingTicket | undefined {
  const fragment = window.location.hash.slice(1);
  if (fragment) return fromFragment(fragment);
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? 'null');
    if (
      saved &&
      typeof saved.ticket === 'string' &&
      ticketPattern.test(saved.ticket) &&
      Number.isSafeInteger(saved.savedAt) &&
      saved.savedAt <= Date.now() &&
      Date.now() - saved.savedAt < maxAgeMs
    ) {
      const expiresAtMs = saved.expiresAtMs ?? saved.savedAt + maxAgeMs;
      if (Number.isSafeInteger(expiresAtMs) && expiresAtMs > Date.now())
        return {
          ticket: saved.ticket,
          savedAt: saved.savedAt,
          expiresAtMs: Math.min(expiresAtMs, saved.savedAt + maxAgeMs),
        };
    }
    window.sessionStorage.removeItem(storageKey);
  } catch {
    /* Invalid or blocked tab storage is treated as an absent ticket. */
  }
  return undefined;
}

function AuthenticatedLink({
  ticket,
  expiresAtMs,
  onResult,
  onForeign,
}: {
  ticket: string;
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
        to={buildLoginRedirectUrl(location.pathname, location.search, location.hash)}
        replace
      />
    );
  if (!user?.id || !owner || checked !== owner) return <Loading />;
  return (
    <OwnedLink
      key={JSON.stringify([owner, ticket])}
      principalKey={owner}
      accountLabel={user.email || user.name || user.id}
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
  expiresAtMs,
  onResult,
}: {
  principalKey: string;
  accountLabel: string;
  ticket: string;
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
        result.ok && 'identity' in result.value ? result.value.identity.agentId : undefined,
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
        <div className="flex w-full max-w-lg flex-col items-start gap-3 p-6">
          <Alert variant="error">{localize('com_ui_channel_link_error')}</Alert>
          <Button
            type="button"
            variant="outline"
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
        agentLabel={agent.data?.name ?? undefined}
        appTitle={config.data?.appTitle}
        principalKey={principalKey}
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
  const [pending, setPending] = useState(initialTicket);
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!location.hash) return;
    const next = fromFragment(location.hash.slice(1));
    setPending(next);
    try {
      if (next) window.sessionStorage.setItem(storageKey, JSON.stringify(next));
      else window.sessionStorage.removeItem(storageKey);
    } catch {
      /* Sign-in remains possible; blocked storage requires requesting another ticket. */
    }
    // Update both native history and router location before any auth redirect can read it.
    navigate({ pathname: location.pathname, search: location.search, hash: '' }, { replace: true });
  }, [location.hash, location.pathname, location.search, navigate]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(
      () => {
        setPending((current) => (current?.ticket === pending.ticket ? undefined : current));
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
    setPending(undefined);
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
      if (next.expiresAtMs !== pending.expiresAtMs)
        setPending((current) => (current?.ticket === pending.ticket ? next : current));
    },
    [pending],
  );
  if (location.hash) return <Loading />;
  return (
    <AuthContextProvider>
      <AuthenticatedLink
        key={pending?.savedAt ?? 'absent'}
        ticket={pending?.ticket ?? ''}
        expiresAtMs={pending?.expiresAtMs ?? 0}
        onResult={onResult}
        onForeign={onForeign}
      />
    </AuthContextProvider>
  );
}
