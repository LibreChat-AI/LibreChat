import type { AgentSecret } from 'librechat-data-provider';
import { useSavedLine } from './text';
import { useLocalize } from '~/hooks';
import { Name } from './parts';
import { cn } from '~/utils';

/** Where a secret is sent and who saved its value. */
export function Details({ secret, isOff }: { secret: AgentSecret; isOff?: boolean }) {
  const localize = useLocalize();
  const savedLine = useSavedLine();
  return (
    <>
      {secret.hosts.length > 0 && (
        <span className="text-text-secondary block text-xs wrap-anywhere">
          {localize('com_ui_secret_sent_to', { 0: secret.hosts.join(', ') })}
        </span>
      )}
      {/* Without a value the line asks to add one, which nobody can while secrets are off. */}
      {(secret.saved || !isOff) && (
        <span
          className={cn(
            'block text-xs',
            secret.saved ? 'text-text-secondary' : 'text-status-error',
          )}
        >
          {savedLine(secret)}
        </span>
      )}
    </>
  );
}

export default function About({ secret }: { secret: AgentSecret }) {
  return (
    <span className="min-w-0 flex-1">
      <Name>{secret.name}</Name>
      <Details secret={secret} />
    </span>
  );
}
