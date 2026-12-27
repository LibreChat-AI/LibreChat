import { useEffect } from 'react';
import { KeyRound } from 'lucide-react';
import { useLiveAnnouncer } from '~/Providers/AnnouncerContext';
import useLocalize from '~/hooks/useLocalize';

/**
 * In place of an artifact, or of the interactive view of a tool, while LibreChat needs the focus
 * for itself. See `useAway`. All of it is in spans: a view can stand inside a paragraph.
 */
export default function Away({ isView = false }: { isView?: boolean }) {
  const localize = useLocalize();
  const { announcePolite } = useLiveAnnouncer();
  const title = localize(isView ? 'com_ui_mcp_app_away' : 'com_ui_exhibit_away');
  const detail = localize('com_ui_exhibit_away_info');
  /** A dialog in front hides everything else from a screen reader. */
  useEffect(() => {
    announcePolite({ message: `${title}. ${detail}`, isStatus: true });
  }, [announcePolite, title, detail]);
  return (
    <span className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-10 text-center">
      <span className="bg-surface-tertiary text-text-secondary flex size-11 items-center justify-center rounded-full">
        <KeyRound className="size-5" aria-hidden="true" />
      </span>
      <span className="block max-w-sm">
        <span className="block text-base font-semibold">{title}</span>
        <span className="text-text-secondary mt-1 block text-sm leading-6">{detail}</span>
      </span>
    </span>
  );
}
