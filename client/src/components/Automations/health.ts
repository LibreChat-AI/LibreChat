import { useMemo } from 'react';
import type {
  ConnectionChoice,
  IntegrationAccountView,
  IntegrationFeature,
} from 'librechat-data-provider';
import { isHeld } from '~/components/Nav/SettingsTabs/Integrations/Follow';
import { useIntegrationsQuery } from '~/data-provider/Integrations';
import { useEventSetupConnections } from '~/data-provider/Events';
import { useLocalize } from '~/hooks';

export interface Issue {
  text: string;
  held?: boolean;
  account?: IntegrationAccountView;
  features?: IntegrationFeature[];
}

/** Only setup knows who paused the connection and which account backs a token. */
export function useConnectionIssues(connections: readonly ConnectionChoice[], selected?: string) {
  const localize = useLocalize();
  const tokens = connections.some((one) => one.kind === 'github_token');
  const paused = connections.some((one) => one.id === selected && one.status === 'suspended');
  const setup = useEventSetupConnections(tokens || paused);
  const integrations = useIntegrationsQuery(tokens);
  return useMemo(() => {
    const issues = new Map<string, Issue>();
    for (const one of connections) {
      if (one.status === 'suspended')
        issues.set(one.id, { text: localize('com_ui_events_connection_suspended') });
    }
    const accounts = new Map(integrations.data?.accounts.map((one) => [one.id, one]));
    const provider = integrations.data?.providers.find((one) => one.provider === 'github');
    for (const one of setup.data?.connections ?? []) {
      const issue = issues.get(one.id);
      if (issue && !setup.isError) issue.held = isHeld(one);
      if (!tokens || one.kind !== 'github_token' || !one.integration) continue;
      const account = accounts.get(one.integration);
      if (account && account.status !== 'active') {
        issues.set(one.id, {
          text: localize(
            account.status === 'missing_permission'
              ? 'com_ui_integrations_account_missing_permission'
              : 'com_ui_trigger_signed_out',
          ),
          account,
          features:
            !setup.isError && !integrations.isError && setup.data?.tokens
              ? provider?.features.filter(
                  (feature) =>
                    (feature === 'events' || feature === 'pulls') && account.features[feature],
                )
              : [],
        });
      }
    }
    return issues;
  }, [
    connections,
    tokens,
    setup.data,
    setup.isError,
    integrations.data,
    integrations.isError,
    localize,
  ]);
}
