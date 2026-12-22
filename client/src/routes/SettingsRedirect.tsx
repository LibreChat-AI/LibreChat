import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { Navigate } from 'react-router-dom';
import { SettingsTabValues } from 'librechat-data-provider';
import { openSettingsAtom } from '~/components/Nav/Settings';

export default function SettingsRedirect({ connections = false }: { connections?: boolean }) {
  const openSettings = useSetAtom(openSettingsAtom);
  useEffect(() => {
    openSettings(
      connections
        ? { tab: SettingsTabValues.INTEGRATIONS, section: 'integrations' }
        : { tab: SettingsTabValues.MEMORIES },
    );
  }, [connections, openSettings]);
  return <Navigate to="/c/new" replace={true} />;
}
