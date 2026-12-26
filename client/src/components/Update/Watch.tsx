import { useRef, useEffect, useContext } from 'react';
import { useSetAtom } from 'jotai';
import { LiveStatus } from '@librechat/client';
import { useQueryClient } from '@tanstack/react-query';
import { Time, dataService, onAppRevision } from 'librechat-data-provider';
import type { SettingsWatch } from './settings';
import { pageRevision, filesChangedAtom, settingsChangedAtom } from './state';
import { onLoadedChange, compareSettings } from './compare';
import { createSettingsWatch } from './settings';
import useUpdateNotice from './useUpdateNotice';
import { createPresence } from './presence';
import { UpdateHostContext } from './host';

/**
 * Listens to the codes on the replies the app gets anyway and says when this tab is outdated.
 * Signed in, the health check keeps an idle tab hearing from the server. Signed out nothing does,
 * so a sign-in page somebody returns to after ten minutes asks once.
 */
export default function Watch() {
  const client = useQueryClient();
  const { userId } = useContext(UpdateHostContext);
  const signedIn = useRef(false);
  signedIn.current = userId != null;
  const setFiles = useSetAtom(filesChangedAtom);
  const setSettings = useSetAtom(settingsChangedAtom);
  const { visible, title } = useUpdateNotice();

  useEffect(() => {
    const own = pageRevision();
    if (own == null) {
      return;
    }
    const presence = createPresence(setFiles);
    let heardAt = Date.now();
    const stop = onAppRevision(({ app }) => {
      heardAt = Date.now();
      presence.seen(app !== own, !signedIn.current);
    });
    const onFocus = () => {
      if (signedIn.current || Date.now() - heardAt < Time.TEN_MINUTES) {
        return;
      }
      heardAt = Date.now();
      dataService.healthCheck().catch(() => undefined);
    };
    window.addEventListener('focus', onFocus);
    return () => {
      stop();
      presence.reset();
      window.removeEventListener('focus', onFocus);
    };
  }, [setFiles]);

  /** Only signed-in replies name settings, and the first can come before the user is known here. */
  const settings = useRef<SettingsWatch | null>(null);
  useEffect(() => {
    if (pageRevision() == null) {
      return;
    }
    const watch = createSettingsWatch(createPresence(setSettings), () => compareSettings(client));
    const stop = onAppRevision(watch.seen);
    const release = onLoadedChange(client, watch.changed);
    settings.current = watch;
    return () => {
      stop();
      release();
      watch.reset();
      settings.current = null;
    };
  }, [client, setSettings]);

  useEffect(() => {
    if (userId != null) {
      return () => settings.current?.reset();
    }
  }, [userId]);

  return <LiveStatus message={visible ? title : ''} />;
}
