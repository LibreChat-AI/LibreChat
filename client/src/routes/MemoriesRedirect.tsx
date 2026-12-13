import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { Navigate } from 'react-router-dom';
import { SettingsTabValues } from 'librechat-data-provider';
import { openSettingsAtom } from '~/components/Nav/Settings';

/** Memories live in Settings now; an old page link opens that tab over a new chat. */
export default function MemoriesRedirect() {
  const openSettings = useSetAtom(openSettingsAtom);
  useEffect(() => {
    openSettings({ tab: SettingsTabValues.MEMORIES });
  }, [openSettings]);
  return <Navigate to="/c/new" replace={true} />;
}
