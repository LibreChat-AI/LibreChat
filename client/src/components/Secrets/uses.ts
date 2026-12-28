import { useToastContext } from '@librechat/client';
import type {
  AgentSecret,
  AgentSecretTool,
  AgentSecretField,
  AgentSecretFieldUse,
  SaveAgentSecretRequest,
} from 'librechat-data-provider';
import { useAuthContext, useLocalize } from '~/hooks';
import { useSaveAgentSecret } from '~/data-provider';
import { REFUSAL_TEXT } from './text';

export type Uses = SaveAgentSecretRequest['uses'];
export type Place = Pick<AgentSecretFieldUse, 'tool' | 'field'>;

const isSame = (a: Place, b: Place): boolean => a.tool === b.tool && a.field === b.field;

export const findUse = ({ uses }: AgentSecret, place: Place): AgentSecretFieldUse | undefined =>
  uses.fields?.find((use) => isSame(use, place));

/** The secret that fills a field. There is one at most. */
export const findSecret = (secrets: AgentSecret[], place: Place): AgentSecret | undefined =>
  secrets.find((secret) => findUse(secret, place) != null);

/** What secrets still fill though the tool no longer asks for it. It can only be switched off. */
export function findGone(tool: AgentSecretTool, secrets: AgentSecret[]) {
  if (tool.blocked != null && tool.blocked !== 'no_key') return [];
  return secrets.flatMap((secret) =>
    (secret.uses.fields ?? [])
      .filter((use) => use.tool === tool.tool)
      .filter(({ field }) => tool.fields.every(({ name }) => name !== field))
      .map(({ field }) => ({ secret, place: { tool: tool.tool, field } })),
  );
}

/** The uses of a secret once it fills a field, or no longer does. */
export function switchField(secret: AgentSecret, place: Place, on: boolean): Uses {
  const others = (secret.uses.fields ?? [])
    .filter((use) => !isSame(use, place))
    .map(({ tool, field }) => ({ tool, field }));
  const isChanged = findUse(secret, place)?.changed === true;
  return {
    coding: secret.uses.coding,
    fields: on ? [...others, { ...place, ...(isChanged && { renew: true as const }) }] : others,
  };
}

/** Whether a change sends the value somewhere it is not sent now. */
export const widens = (secret: AgentSecret, uses: Uses): boolean =>
  (uses.coding && !secret.uses.coding) ||
  (uses.fields ?? []).some((place) => {
    const use = findUse(secret, place);
    return use == null || (use.changed === true && place.renew === true);
  });

/** Whether the tool does not run: it takes all its values from the agent, and one is not there. */
export const isLacking = (tool: AgentSecretTool, field: AgentSecretField, secrets: AgentSecret[]) =>
  field.required &&
  !tool.combines &&
  findSecret(secrets, { tool: tool.tool, field: field.name }) == null &&
  tool.fields.some(({ name }) => findSecret(secrets, { tool: tool.tool, field: name }) != null);

/** Saves who may use a secret. `onValue` asks for the value where the change takes it. */
export function useSaveUses(
  agentId: string,
  onValue: (secret: AgentSecret, uses: Uses, from: HTMLElement | null) => void,
) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const { mutate, isLoading, variables } = useSaveAgentSecret();

  const change = (secret: AgentSecret, uses: Uses, from: HTMLElement | null) => {
    if (widens(secret, uses) && secret.setBy?.id !== user?.id) {
      onValue(secret, uses, from);
      return;
    }
    const { name, hosts, note } = secret;
    mutate(
      { agentId, name, hosts, uses, ...(note && { note }) },
      {
        onError: ({ code }) =>
          code === 'value_needed'
            ? onValue(secret, uses, from)
            : showToast({ message: localize(REFUSAL_TEXT[code]), status: 'error' }),
      },
    );
  };
  return { change, saving: isLoading ? variables : undefined };
}
