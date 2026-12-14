import { useCallback } from 'react';
import { atom, useSetAtom } from 'jotai';
import { SettingsTabValues } from 'librechat-data-provider';
import type { ConnectionProvider } from 'librechat-data-provider';
import { openSettingsAtom } from '~/components/Nav/Settings';

export interface EventConnectionsDialogRequest {
  nonce: number;
  provider?: ConnectionProvider;
}

let nextRequestNonce = 1;

/** Pending request to open the Event connections dialog inside Settings, optionally focused on one provider. */
export const eventConnectionsDialogAtom = atom<EventConnectionsDialogRequest | null>(null);

/** Opens Settings > Account > Connected accounts, optionally popping straight into the Event connections dialog. */
export function useOpenEventConnections() {
  const openSettings = useSetAtom(openSettingsAtom);
  const setDialogRequest = useSetAtom(eventConnectionsDialogAtom);
  return useCallback(
    (options?: {
      provider?: ConnectionProvider;
      trigger?: HTMLButtonElement | null;
      openDialog?: boolean;
    }) => {
      setDialogRequest(
        options?.openDialog === false
          ? null
          : { nonce: nextRequestNonce++, provider: options?.provider },
      );
      openSettings({
        tab: SettingsTabValues.ACCOUNT,
        section: 'connections',
        trigger: options?.trigger ?? null,
      });
    },
    [openSettings, setDialogRequest],
  );
}
