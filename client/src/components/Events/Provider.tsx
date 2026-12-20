import { useCallback } from 'react';
import { Webhook } from 'lucide-react';
import { connectionKind } from 'librechat-data-provider';
import type { ConnectionProvider, ConnectionKind } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Each provider's name, as a connection's label says it. */
export const sourceLabels: Record<ConnectionProvider, TranslationKeys> = {
  github: 'com_ui_events_provider_github',
  linear: 'com_ui_events_provider_linear',
  webhook: 'com_ui_events_provider_webhook',
};

/**
 * A kind's qualifier beside its provider's name, for the kinds that are not the provider's
 * default. A connection kind without an entry reads as its provider alone.
 */
const kindLabels: Partial<Record<ConnectionKind, TranslationKeys>> = {
  github_token: 'com_ui_events_connection_token',
};

/** What a label needs of a connection: its provider and the account or source it stands for. */
export type LabelledConnection = {
  provider: ConnectionProvider;
  account: string;
  kind?: ConnectionKind;
};

/** The provider's mark. Decorative: the label's text names the provider. */
export function ProviderIcon({
  provider,
  className,
}: {
  provider: ConnectionProvider;
  className?: string;
}) {
  const size = cn('size-4 shrink-0', className);
  if (provider === 'webhook') {
    return <Webhook className={size} aria-hidden="true" />;
  }
  return (
    <svg viewBox="0 0 24 24" className={size} aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d={
          provider === 'github'
            ? 'M12 0a12 12 0 0 0-3.84 23.399c.608.112.832-.256.832-.576v-2.015c-3.395.736-4.115-1.632-4.115-1.632a3.241 3.241 0 0 0-1.359-1.792c-1.104-.736.064-.736.064-.736a2.566 2.566 0 0 1 1.824 1.216a2.638 2.638 0 0 0 3.616 1.024a2.607 2.607 0 0 1 .768-1.6c-2.688-.32-5.504-1.344-5.504-5.984a4.677 4.677 0 0 1 1.216-3.168a4.383 4.383 0 0 1 .128-3.136s1.024-.32 3.36 1.216a11.66 11.66 0 0 1 6.112 0c2.336-1.536 3.36-1.216 3.36-1.216a4.354 4.354 0 0 1 .128 3.136a4.628 4.628 0 0 1 1.216 3.168c0 4.672-2.848 5.664-5.536 5.952a2.881 2.881 0 0 1 .832 2.24v3.36c0 .32.224.672.832.576A12 12 0 0 0 12 0z'
            : 'M2.886 4.18A11.982 11.982 0 0 1 11.99 0C18.624 0 24 5.376 24 12.009c0 3.64-1.62 6.903-4.18 9.105L2.887 4.18ZM1.817 5.626l16.556 16.556c-.524.33-1.075.62-1.65.866L.951 7.277c.247-.575.537-1.126.866-1.65ZM.322 9.163l14.515 14.515c-.71.172-1.443.282-2.195.322L0 11.358a12 12 0 0 1 .322-2.195Zm-.17 4.862 9.823 9.824a12.02 12.02 0 0 1-9.824-9.824Z'
        }
      />
    </svg>
  );
}

/** The words a connection is named by: its provider (and kind, where it has one) and account. */
export function useConnectionText(): (connection: LabelledConnection) => string {
  const localize = useLocalize();
  return useCallback(
    (connection: LabelledConnection) => {
      const qualifier = kindLabels[connection.kind ?? connectionKind(connection)];
      const source = localize(sourceLabels[connection.provider]);
      return localize('com_ui_events_connection_label', {
        0: qualifier != null ? `${source} (${localize(qualifier)})` : source,
        1: connection.account,
      });
    },
    [localize],
  );
}

/**
 * A connection as a subscription shows where its events come from: the provider's mark and
 * "GitHub · account". A connection that no longer exists reads as removed.
 */
export function ConnectionLabel({
  connection,
  className,
}: {
  connection?: LabelledConnection | null;
  className?: string;
}) {
  const localize = useLocalize();
  const text = useConnectionText();
  if (connection == null) {
    return (
      <span className={cn('truncate', className)}>{localize('com_ui_events_connection_gone')}</span>
    );
  }
  const words = text(connection);
  return (
    <span
      data-testid="event-connection-label"
      className={cn('flex min-w-0 items-center gap-1.5', className)}
      title={words}
    >
      <ProviderIcon provider={connection.provider} className="size-3.5" />
      <span className="truncate">{words}</span>
    </span>
  );
}
