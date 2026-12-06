import type { ConnectionProvider } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { ProviderIcon } from './Provider';
import { useLocalize } from '~/hooks';

/**
 * One provider in the connections catalog, as GitHub lists an integration: its mark, name and
 * what its events are, the ways to connect it, each with what sets it apart, and what is
 * connected through it already.
 */
export function ProviderCard({
  provider,
  title,
  description,
  ways,
  installed,
  children,
}: {
  provider: ConnectionProvider;
  title: string;
  description: string;
  /** The ways to connect this provider the caller may use; none renders no such list. */
  ways?: ReactNode;
  installed?: ReactNode;
  /** A provider whose adding and listing are one form, such as webhook sources, puts it here. */
  children?: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <section
      aria-label={title}
      data-testid={`event-provider-${provider}`}
      className="border-border-light bg-surface-secondary flex min-w-0 flex-col rounded-2xl border p-4"
    >
      <div className="flex items-start gap-3">
        <span className="bg-surface-tertiary text-text-primary flex size-10 shrink-0 items-center justify-center rounded-xl">
          <ProviderIcon provider={provider} className="size-5" />
        </span>
        <div className="flex min-w-0 flex-col">
          <h2 className="text-text-primary text-sm font-semibold wrap-anywhere">{title}</h2>
          <p className="text-text-secondary text-sm text-pretty wrap-anywhere">{description}</p>
        </div>
      </div>
      {ways != null && (
        <div className="mt-4 flex min-w-0 flex-col gap-2">
          <h3 className="text-text-secondary text-2xs font-medium tracking-wide uppercase">
            {localize('com_ui_events_ways_to_connect')}
          </h3>
          <ul className="flex min-w-0 flex-col gap-2">{ways}</ul>
        </div>
      )}
      {children != null && <div className="mt-4 flex min-w-0 flex-col gap-2">{children}</div>}
      {installed != null && (
        <div className="mt-4 flex min-w-0 flex-col gap-2">
          <h3 className="text-text-secondary text-2xs font-medium tracking-wide uppercase">
            {localize('com_ui_events_connected')}
          </h3>
          {installed}
        </div>
      )}
    </section>
  );
}

/**
 * One way to connect a provider: what it is, one line on how it differs from the others, its
 * actions, and the operator details behind a disclosure rather than on the page.
 */
export function Way({
  title,
  note,
  actions,
  details,
}: {
  title: string;
  note: string;
  actions: ReactNode;
  details?: ReactNode;
}) {
  const localize = useLocalize();
  return (
    <li className="border-border-light bg-surface-primary flex min-w-0 flex-col gap-2 rounded-xl border p-3">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <span className="text-text-primary text-sm font-medium wrap-anywhere">{title}</span>
          <span className="text-text-secondary text-xs text-pretty wrap-anywhere">{note}</span>
        </div>
        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">{actions}</div>
      </div>
      {details != null && (
        <details className="text-text-secondary min-w-0 text-xs">
          <summary className="cursor-pointer select-none">
            {localize('com_ui_events_setup_details')}
          </summary>
          <div className="mt-2 flex min-w-0 flex-col gap-2">{details}</div>
        </details>
      )}
    </li>
  );
}
