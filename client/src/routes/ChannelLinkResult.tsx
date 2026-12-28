import { useEffect, useRef, useState } from 'react';
import { Button } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import type { TranslationKeys } from '~/hooks';
import { discardExpiredLink, readLinkTicket } from '~/utils/linkTicket';
import { ErrorMessage } from '~/components/Auth/ErrorMessage';
import LinkLayout from '~/components/Channels/LinkLayout';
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
    <LinkLayout titleId="link-result">
      <div className="space-y-5">
        <h1
          id="link-result"
          ref={title}
          tabIndex={-1}
          className="text-2xl font-semibold tracking-tight text-balance focus:outline-none"
        >
          {localize(
            linked
              ? 'com_ui_discord_link_result_title_linked'
              : 'com_ui_discord_link_result_title_failed',
          )}
        </h1>
        {linked ? (
          <p role="status">{localize('com_ui_discord_link_result_linked')}</p>
        ) : (
          <ErrorMessage>
            {localize(message)}
            {!retry && resumable.includes(code) && ' ' + localize('com_ui_discord_link_restart')}
          </ErrorMessage>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {retry && (
            <Button asChild variant="submit">
              <a href={withBasePath('/channels/link')}>
                {localize('com_ui_discord_link_result_retry')}
              </a>
            </Button>
          )}
          <Button asChild variant={linked ? 'submit' : 'outline'}>
            <a href={withBasePath('/')}>{localize('com_ui_channel_link_go_home')}</a>
          </Button>
        </div>
      </div>
    </LinkLayout>
  );
}
