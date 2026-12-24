import { useEffect } from 'react';
import { KeyRound } from 'lucide-react';
import { useLiveAnnouncer } from '~/Providers/AnnouncerContext';
import useLocalize from '~/hooks/useLocalize';

/** In place of an artifact while LibreChat needs the focus for itself. See `useAway`. */
export default function Away() {
  const localize = useLocalize();
  const { announcePolite } = useLiveAnnouncer();
  const title = localize('com_ui_exhibit_away');
  const detail = localize('com_ui_exhibit_away_info');
  /** A dialog in front hides everything else from a screen reader. */
  useEffect(() => {
    announcePolite({ message: `${title}. ${detail}`, isStatus: true });
  }, [announcePolite, title, detail]);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 py-10 text-center">
      <span className="bg-surface-tertiary text-text-secondary flex size-11 items-center justify-center rounded-full">
        <KeyRound className="size-5" aria-hidden="true" />
      </span>
      <div className="max-w-sm">
        <p className="text-base font-semibold">{title}</p>
        <p className="text-text-secondary mt-1 text-sm leading-6">{detail}</p>
      </div>
    </div>
  );
}
