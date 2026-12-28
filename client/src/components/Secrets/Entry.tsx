import { useEffect, useRef } from 'react';
import { Chip } from '@librechat/client';
import { ChevronRight, KeyRound } from 'lucide-react';
import type { AgentSecret } from 'librechat-data-provider';
import { useAgentPanelContext } from '~/Providers';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';

/** The way from the builder to the agent's secrets, with how many there are. */
export default function Entry({ secrets, isOff }: { secrets?: AgentSecret[]; isOff?: boolean }) {
  const localize = useLocalize();
  const ref = useRef<HTMLButtonElement>(null);
  const { activePanel, setActivePanel } = useAgentPanelContext();
  const isAway = activePanel === Panel.secrets;
  const wasAway = useRef(isAway);
  useEffect(() => {
    if (wasAway.current && !isAway) ref.current?.focus();
    wasAway.current = isAway;
  }, [isAway]);
  const lost = secrets?.filter(({ saved }) => !saved).length ?? 0;
  const missing = isOff ? 0 : lost;
  const saved = (secrets?.length ?? 0) - missing;
  let detail = '';
  if (secrets != null) {
    detail =
      saved > 0
        ? localize('com_ui_secret_count', { count: saved })
        : localize('com_ui_secret_count_none');
  }
  return (
    <button
      ref={ref}
      type="button"
      className="border-border-light hover:bg-surface-secondary focus-visible:ring-text-primary my-2 flex w-full items-center gap-3 rounded-xl border p-3 text-start transition-colors focus:outline-hidden focus-visible:ring-2"
      onClick={() => setActivePanel(Panel.secrets)}
    >
      <KeyRound className="text-text-secondary size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{localize('com_ui_secrets')}</span>
        <span className="text-text-secondary block min-h-4 text-xs">{detail}</span>
      </span>
      {missing > 0 && (
        <Chip tone="error">{localize('com_ui_secret_count_missing', { count: missing })}</Chip>
      )}
      <ChevronRight
        className="text-text-secondary size-4 shrink-0 rtl:-scale-x-100"
        aria-hidden="true"
      />
    </button>
  );
}
