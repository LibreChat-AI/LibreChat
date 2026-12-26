import { useCallback, useEffect, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { Time } from 'librechat-data-provider';
import { quietAtom, laterAtom, applyUpdate, changedAtom } from './state';
import { useGetStartupConfig } from '~/data-provider';
import { DEFAULT_APP_TITLE } from '~/utils';
import { useLocalize } from '~/hooks';

export interface UpdateNotice {
  visible: boolean;
  /** "LibreChat was updated", with the deployment's own name. */
  title: string;
  update: () => void;
  later: () => void;
}

/** What every place that shows the notice needs, so all of them appear and leave together. */
export default function useUpdateNotice(): UpdateNotice {
  const localize = useLocalize();
  const changed = useAtomValue(changedAtom);
  const [hiddenUntil, setHiddenUntil] = useAtom(laterAtom);
  const until = Math.max(hiddenUntil, useAtomValue(quietAtom));
  const [now, setNow] = useState(Date.now);
  /** Only what the page has loaded: the notice must never be the reason for a request. */
  const { data: config } = useGetStartupConfig({ enabled: false });

  useEffect(() => {
    const wait = until - Date.now();
    setNow(Date.now());
    if (!changed || wait <= 0) {
      return;
    }
    const timer = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(timer);
  }, [changed, until]);

  const later = useCallback(() => setHiddenUntil(Date.now() + Time.ONE_DAY), [setHiddenUntil]);

  return {
    visible: changed && now >= until && config?.interface?.updateNotice !== false,
    title: localize('com_ui_update_notice', { 0: config?.appTitle?.trim() || DEFAULT_APP_TITLE }),
    update: applyUpdate,
    later,
  };
}
