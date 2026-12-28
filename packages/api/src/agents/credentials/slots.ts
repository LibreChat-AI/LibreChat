import { stripAgentIdSuffix, Tools } from 'librechat-data-provider';
import type { AgentSecretField, TCustomConfig, TPlugin } from 'librechat-data-provider';
import type { WebSearchEnv } from '~/web/web';
import { toolkitParent } from '~/tools/toolkits/mapping';
import { getOwnWebSearchFields } from '~/web/own';

/** Slot names come from a request, so one like `constructor` must not find an inherited entry. */
export const own = <T>(record: Readonly<Record<string, T>>, name: string): T | undefined =>
  Object.prototype.hasOwnProperty.call(record, name) ? record[name] : undefined;

export type ToolManifest = Readonly<Record<string, TPlugin | undefined>>;

/** Fields of built-in tools that name a place and are no secret. */
const PLAIN_FIELDS: ReadonlySet<string> = new Set([
  'SD_WEBUI_URL',
  'GOOGLE_CSE_ID',
  'AZURE_AI_SEARCH_INDEX_NAME',
  'AZURE_AI_SEARCH_SERVICE_ENDPOINT',
]);

/** Whether a built-in tool's field is a secret, as every field is that is not known to be none. */
export const isSecretField = (name: string): boolean => !PLAIN_FIELDS.has(name);

/** The slot a tool takes its key from. The tools of one toolkit share it. */
export function getCredentialSlot(tool: string): string {
  return own(toolkitParent, tool) ?? tool;
}

/** What the secrets of an agent need to know of it. Its own list says which tools use one. */
export interface SecretAgent {
  id?: string;
  secret_tools?: string[];
}

export const usesSecret = (agent: SecretAgent | null | undefined, slot: string): boolean =>
  agent?.secret_tools?.includes(slot) === true;

/** Whether a built-in tool of an agent takes its key from the agent, and then no key of anyone else. */
export const usesAgentSecret = (agent: SecretAgent | null | undefined, tool: string): boolean =>
  usesSecret(agent, getCredentialSlot(tool));

/** Whose secrets an agent uses. One that answers beside another one has a number after its saved id. */
export const getSecretOwner = (agent: SecretAgent | null | undefined): string =>
  stripAgentIdSuffix(agent?.id ?? '');

/** The field a key is saved under, where a tool also reads the deployment's from others. */
export const getOwnField = (authField: string): string => authField.split('||')[0];

/** The fields of a tool that a secret can fill, or nothing where it takes no key. */
export function getSlotFields(
  slot: string,
  {
    env,
    manifest,
    webSearch,
  }: { env: WebSearchEnv; manifest: ToolManifest; webSearch: TCustomConfig['webSearch'] },
): AgentSecretField[] | undefined {
  if (slot === Tools.web_search) return getOwnWebSearchFields(webSearch, env);
  const auth = own(manifest, slot)?.authConfig;
  if (!auth?.length) return undefined;
  return auth.map(({ authField, label }) => {
    const name = getOwnField(authField);
    return { name, title: label, required: true, sensitive: isSecretField(name) };
  });
}
