import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, Button, ThemeSelector } from '@librechat/client';
import type { TranslationKeys } from '~/hooks';
import { discardExpiredLink, readLinkTicket } from '~/utils/linkTicket';
import { withBasePath } from '~/utils/redirect';
import { useLocalize } from '~/hooks';

/** Failures after which the accepted ticket still stands and its proof can start again. */
const resumable = ['denied', 'unavailable', 'invalid_state'];
const errors: Record<string, TranslationKeys> = {
  identity_mismatch: 'com_ui_discord_link_result_identity_mismatch',
  denied: 'com_ui_discord_link_result_denied',
  invalid_state: 'com_ui_discord_link_result_invalid_state',
  not_configured: 'com_ui_discord_link_result_not_configured',
  unavailable: 'com_ui_discord_link_result_unavailable',
};

/** Where the Discord identity proof lands. Only known codes pick copy; query text is never shown. */
export default function ChannelLinkResult() {
  const localize = useLocalize();
  const [params] = useSearchParams();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
  }, []);
  const linked = params.get('provider') === 'discord' && params.get('result') === 'linked';
  const code = params.get('error') ?? '';
  const message = Object.hasOwn(errors, code) ? errors[code] : 'com_ui_discord_link_result_unknown';
  const [pending, setPending] = useState(() => readLinkTicket().pending);
  useEffect(() => {
    if (!pending) {
      discardExpiredLink();
      return;
    }
    const timer = window.setTimeout(
      () => setPending(readLinkTicket().pending),
      Math.max(0, pending.expiresAtMs - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pending]);
  const retry =
    params.get('provider') === 'discord' &&
    !linked &&
    resumable.includes(code) &&
    pending?.ticket.startsWith('discord.');
  return (
    <main className="bg-surface-primary text-text-primary flex min-h-screen flex-col items-center justify-center px-4 py-8">
      <section className="w-full max-w-lg space-y-5 p-2 sm:p-5">
        <h1 ref={title} tabIndex={-1} className="text-2xl font-semibold tracking-tight">
          {localize(
            linked
              ? 'com_ui_discord_link_result_title_linked'
              : 'com_ui_discord_link_result_title_failed',
          )}
        </h1>
        {linked ? (
          <Alert variant="success" role="status">
            {localize('com_ui_discord_link_result_linked')}
          </Alert>
        ) : (
          <Alert variant="error">
            {localize(message)}
            {!retry && resumable.includes(code) && ' ' + localize('com_ui_discord_link_restart')}
          </Alert>
        )}
        {retry && (
          <Button asChild size="lg" className="w-full">
            <a href={withBasePath('/channels/link')}>
              {localize('com_ui_discord_link_result_retry')}
            </a>
          </Button>
        )}
        <Button asChild size="lg" variant={linked ? 'default' : 'outline'} className="w-full">
          <a href={withBasePath('/')}>{localize('com_ui_channel_link_go_home')}</a>
        </Button>
      </section>
      <div className="mt-6">
        <ThemeSelector returnThemeOnly />
      </div>
    </main>
  );
}
