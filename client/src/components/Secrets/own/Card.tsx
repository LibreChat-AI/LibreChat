import { useEffect, useRef, useState } from 'react';
import { Trans } from 'react-i18next';
import { KeyRound } from 'lucide-react';
import { Button } from '@librechat/client';
import type { OwnAgentSecret } from 'librechat-data-provider';
import type { Needed } from './find';
import { useOwnAgentSecretsQuery } from '~/data-provider';
import { mainTextareaId } from '~/common';
import { useLocalize } from '~/hooks';
import Dialog from './Dialog';

/**
 * Under a reply whose commands had to do without a value of this person. The server says whether
 * it is still missing, so the card goes away once the value is there.
 */
export default function Card({ agentId, names }: Needed) {
  const localize = useLocalize();
  const { data } = useOwnAgentSecretsQuery(agentId);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const openedRef = useRef(false);
  const [asked, setAsked] = useState<OwnAgentSecret | null>(null);
  const missing = data?.secrets.find(
    ({ name, setAt, newHosts }) => names.includes(name) && (setAt == null || newHosts != null),
  );
  const isAnswered = data != null && missing == null;
  useEffect(() => {
    if (!isAnswered || !openedRef.current) return;
    openedRef.current = false;
    /** The card goes with its button, so the person goes on in the message box. */
    const timer = setTimeout(() => {
      if (document.activeElement === document.body) {
        document.getElementById(mainTextareaId)?.focus();
      }
    });
    return () => clearTimeout(timer);
  }, [isAnswered]);
  if (missing == null) return null;
  return (
    <div
      role="group"
      aria-label={localize('com_ui_own_secret_needed')}
      className="border-border-light bg-surface-secondary my-2 flex w-full flex-wrap items-center gap-3 rounded-xl border p-3"
    >
      <KeyRound className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 basis-56">
        <span className="text-text-primary block text-sm font-medium">
          {localize('com_ui_own_secret_needed')}
        </span>
        <span className="text-text-secondary block text-xs wrap-anywhere">
          <Trans
            i18nKey="com_ui_own_secret_needed_info"
            values={{ name: missing.name }}
            components={{ code: <span className="font-mono" /> }}
          />
        </span>
      </span>
      <Button
        ref={buttonRef}
        variant="submit"
        size="sm"
        onClick={() => {
          openedRef.current = true;
          setAsked(missing);
        }}
      >
        {localize('com_ui_own_secret_add_mine')}
      </Button>
      {asked != null && (
        <Dialog secret={asked} triggerRef={buttonRef} onClose={() => setAsked(null)} />
      )}
    </div>
  );
}
