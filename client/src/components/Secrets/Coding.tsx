import { Laptop } from 'lucide-react';
import { Button } from '@librechat/client';
import { useAgentSecretsQuery } from '~/data-provider';
import { useAgentPanelContext } from '~/Providers';
import { canHaveSecrets } from './shown';
import { useLocalize } from '~/hooks';
import { Panel } from '~/common';
import { Note } from './parts';
import About from './About';

/** In the settings of the coding tools: the secrets that commands can use. */
export default function Coding({ agentId }: { agentId: string }) {
  const localize = useLocalize();
  const { agentsConfig, setActivePanel } = useAgentPanelContext();
  const shown = canHaveSecrets(agentId, agentsConfig);
  const { data } = useAgentSecretsQuery(agentId, shown);
  if (!shown || data == null) return null;
  const used = data.secrets.filter(({ uses }) => uses.coding);
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{localize('com_ui_secrets')}</h3>
      {used.length === 0 ? (
        <p className="text-text-secondary text-sm">{localize('com_ui_secrets_coding_none')}</p>
      ) : (
        <ul className="border-border-light divide-border-light divide-y rounded-xl border">
          {used.map((secret) => (
            <li key={secret.name} className="flex p-3">
              <About secret={secret} />
            </li>
          ))}
        </ul>
      )}
      <Button
        type="button"
        variant="link"
        size="bare-xs"
        className="self-start"
        onClick={() => setActivePanel(Panel.secrets)}
      >
        {localize('com_ui_secrets_open')}
      </Button>
      {used.length > 0 && <Note icon={Laptop}>{localize('com_ui_secret_own_computers')}</Note>}
    </section>
  );
}
