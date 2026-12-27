import { Tools } from 'librechat-data-provider';
import type {
  AgentKeyChoice,
  AgentToolKeys,
  AgentSecretField,
  TCustomConfig,
  TPlugin,
} from 'librechat-data-provider';
import type { WebSearchEnv } from '~/web/web';
import { toolkitParent } from '~/tools/toolkits/mapping';
import { getOwnWebSearchFields } from '~/web/own';

/** Slot names come from a request, so one like `constructor` must not find an inherited entry. */
const own = <T>(record: Readonly<Record<string, T>>, name: string): T | undefined =>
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

export function getCredentialChoice(
  keys: AgentToolKeys | undefined,
  slot: string,
): AgentKeyChoice | undefined {
  return keys && own(keys, slot);
}

/** Fields that name a file on the server, which holds the deployment's key and nobody else's. */
const SERVER_FIELDS: ReadonlySet<string> = new Set(['GOOGLE_SERVICE_KEY_FILE']);

/** The fields of a tool that a person can have saved, by order of use. */
export const getPersonalFields = (authField: string): string[] =>
  authField.split('||').filter((field) => !SERVER_FIELDS.has(field));

/** The field a key is saved under, where a tool also reads the deployment's from others. */
export const getOwnField = (authField: string): string => authField.split('||')[0];

/** What makes up the key of a slot, or nothing where the slot takes none. */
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
  return auth.map(({ authField }) => {
    const name = getOwnField(authField);
    return { name, required: true, sensitive: isSecretField(name) };
  });
}
