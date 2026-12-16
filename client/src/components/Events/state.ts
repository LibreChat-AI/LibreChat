import { useCallback } from 'react';
import { atom, useSetAtom } from 'jotai';
import { SettingsTabValues } from 'librechat-data-provider';
import type { ConnectionProvider } from 'librechat-data-provider';
import { openSettingsAtom } from '~/components/Nav/Settings';

/** An entry of Settings > Integrations that opens as its own dialog. */
export type IntegrationDialog = ConnectionProvider;

export interface EventConnectionsDialogRequest {
  nonce: number;
  provider?: IntegrationDialog;
}

let nextRequestNonce = 1;

/** Pending request to open one provider's dialog inside Settings > Integrations. */
export const eventConnectionsDialogAtom = atom<EventConnectionsDialogRequest | null>(null);

/** Opens Settings > Integrations, optionally popping straight into one provider's dialog. */
export function useOpenEventConnections() {
  const openSettings = useSetAtom(openSettingsAtom);
  const setDialogRequest = useSetAtom(eventConnectionsDialogAtom);
  return useCallback(
    (options?: {
      provider?: IntegrationDialog;
      trigger?: HTMLButtonElement | null;
      openDialog?: boolean;
    }) => {
      setDialogRequest(
        options?.openDialog === false || options?.provider == null
          ? null
          : { nonce: nextRequestNonce++, provider: options.provider },
      );
      openSettings({
        tab: SettingsTabValues.INTEGRATIONS,
        section: 'integrations',
        trigger: options?.trigger ?? null,
      });
    },
    [openSettings, setDialogRequest],
  );
}
