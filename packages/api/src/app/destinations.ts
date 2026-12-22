import { AuthType, EModelEndpoint, extractEnvVariable } from 'librechat-data-provider';
import { getAtPath, setAtPath, unsetAtPath, webSearchUrlApiKeys } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import {
  warnOnce,
  REFUSED_ADDRESS,
  getEndpointAddresses,
  getAzureGroupAddresses,
} from '~/endpoints/address';
import {
  decryptConfigSecret,
  isOpaqueStoredSecret,
  isEncryptedSecretPayload,
} from '~/admin/secrets';
import { referencedNames, visitExpandedStrings } from './allowlist';
import { asRecord, getDestinationValues } from './rebinding';
import { extractBaseURL } from '~/utils/url';

/**
 * A `${NAME}` in a stored config document (a tenant, role, group or user override) is used only at
 * an address the operator pairs that name with: one librechat.yaml sends it to, the provider's own
 * for the names the built-in endpoints read, or one listed under `envDestinations`. A section a
 * platform admin saved pairs its names with its addresses the same way. What librechat.yaml itself
 * holds always matches, since the pairs are read from it.
 */

/** The `params.reason` of the `custom` issue a write gets for a name its address is not paired with. */
export const ENV_DESTINATION_NOT_ALLOWED = 'env_destination_not_allowed';

/** Where each name may be sent, as written. */
type Pairs = Map<string, Set<string>>;

/** One `${NAME}` in a merged config, by AppConfig location. */
interface Reference {
  name: string;
  at: readonly string[];
  /** The entry the reference belongs to: an endpoint, group, server or service. */
  entry: readonly string[];
  /** Every address the entry sends it to, as written. */
  addresses: readonly string[];
}

/** A reference a stored document holds that is not used, by its location in librechat.yaml keys. */
export interface RefusedReference {
  name: string;
  segments: string[];
  addresses: readonly string[];
}

/** Sections without references: raw librechat.yaml, text shown as written, and derived tools. */
const SKIPPED_SECTIONS: ReadonlySet<string> = new Set([
  'config',
  'modelSpecs',
  'availableTools',
  'interfaceConfig',
]);

const OCR_ADDRESS = 'https://api.mistral.ai/v1';

const SPEECH_ADDRESSES: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com/v1/audio',
  elevenlabs: 'https://api.elevenlabs.io/v1/text-to-speech',
};

/** Where each web search service is reached while its URL is unset. */
const WEB_SEARCH_ADDRESSES: Readonly<Record<string, string>> = {
  jinaApiUrl: 'https://api.jina.ai/v1/rerank',
  tavilySearchUrl: 'https://api.tavily.com/search',
  tavilyExtractUrl: 'https://api.tavily.com/extract',
  firecrawlApiUrl: 'https://api.firecrawl.dev',
  keenableApiUrl: 'https://api.keenable.ai',
};

function getText(root: unknown, ...segments: string[]): string {
  const value = getAtPath(root, segments);
  return typeof value === 'string' ? value.trim() : '';
}

/** A setting, or `fallback` while it is blank or names a variable that is not set. */
function getAddress(value: string, fallback: string): string {
  const isUnset = value === '' || /^\$\{[^}]+\}$/.test(extractEnvVariable(value));
  return (isUnset && fallback) || value;
}

/** Where a built-in endpoint sends its key: its proxy alone when one is set. */
function getProviderAddress(config: AppConfig, provider: string): string | undefined {
  const { env } = process;
  switch (provider) {
    case EModelEndpoint.openAI:
      return extractBaseURL(env.OPENAI_REVERSE_PROXY ?? '') || 'https://api.openai.com';
    case EModelEndpoint.anthropic:
      return env.ANTHROPIC_REVERSE_PROXY || 'https://api.anthropic.com';
    case EModelEndpoint.google:
      return (
        config.endpoints?.google?.baseURL ||
        env.GOOGLE_REVERSE_PROXY ||
        'https://generativelanguage.googleapis.com'
      );
    case EModelEndpoint.azureOpenAI:
      return getAzureGroupAddresses({
        instanceName: env.AZURE_OPENAI_API_INSTANCE_NAME,
      })[0];
    case EModelEndpoint.bedrock:
      return `https://${
        env.BEDROCK_REVERSE_PROXY ||
        `bedrock-runtime.${env.BEDROCK_AWS_DEFAULT_REGION}.amazonaws.com`
      }`;
    default:
      return undefined;
  }
}

/** The names each built-in endpoint reads its credentials from. */
const PROVIDER_NAMES: Readonly<Record<string, readonly string[]>> = {
  [EModelEndpoint.openAI]: ['OPENAI_API_KEY'],
  [EModelEndpoint.google]: ['GOOGLE_KEY'],
  [EModelEndpoint.anthropic]: ['ANTHROPIC_API_KEY'],
  [EModelEndpoint.azureOpenAI]: ['AZURE_API_KEY'],
  [EModelEndpoint.bedrock]: [
    'BEDROCK_AWS_BEARER_TOKEN',
    'BEDROCK_AWS_ACCESS_KEY_ID',
    'BEDROCK_AWS_SECRET_ACCESS_KEY',
    'BEDROCK_AWS_SESSION_TOKEN',
  ],
};

/** Where an MCP server sends a value: its OAuth endpoints for OAuth settings, else its URL. */
function getServerAddresses(server: unknown, field: string): string[] {
  const oauth = ['authorization_url', 'token_url', 'revocation_endpoint'].map((key) =>
    getText(server, 'oauth', key),
  );
  const url = getText(server, 'url');
  const usesOAuth = field === 'oauth' || field === 'oauth_headers';
  /** Without a token endpoint of its own the server's URL is asked for one. */
  const addresses = usesOAuth ? [...oauth, getText(server, 'oauth', 'token_url') || url] : [url];
  return [...addresses, getText(server, 'proxy')];
}

function getSpeechAddresses(service: unknown, provider: string): string[] {
  const instance = getText(service, 'instanceName');
  if (instance !== '') {
    return getAzureGroupAddresses({ instanceName: instance }, '');
  }
  const url = getAddress(getText(service, 'url'), SPEECH_ADDRESSES[provider] ?? '');
  return [url, getText(service, 'websocketUrl')];
}

/**
 * Every address a summary may go to: the summarizer's own, else those of whatever its provider
 * name can resolve to. A built-in name matches in lower case too, a custom endpoint in any case,
 * and Azure is reached through its groups when there are any.
 */
function getSummarizationAddresses(config: AppConfig): string[] {
  const { provider = '', parameters } = config.summarization ?? {};
  const own = getDestinationValues(parameters);
  if (own.length > 0) {
    return own;
  }
  const listed = config.endpoints?.[EModelEndpoint.custom];
  const lower = provider.toLowerCase();
  const named = (Array.isArray(listed) ? listed : []).filter(
    (endpoint) => endpoint?.name?.toLowerCase() === lower,
  );
  const groups =
    provider === EModelEndpoint.azureOpenAI
      ? Object.values(config.endpoints?.[EModelEndpoint.azureOpenAI]?.groupMap ?? {})
      : [];
  const builtIn = getProviderAddress(config, provider) ?? getProviderAddress(config, lower) ?? '';
  return [
    ...(groups.length > 0
      ? groups.flatMap((group) => getAzureGroupAddresses(group ?? {}))
      : [builtIn]),
    ...named.flatMap((endpoint) => getEndpointAddresses(endpoint)),
  ];
}

/** The entry the string at `at` belongs to, with the addresses that entry sends it to. */
function getEntry(config: AppConfig, at: readonly string[]): Omit<Reference, 'name' | 'at'> {
  const [section, kind, key] = at;
  const entry = at.slice(0, section === 'mcpConfig' ? 2 : 3);
  const value = getAtPath(config, entry);
  if (section === 'endpoints' && kind === EModelEndpoint.custom) {
    const endpoint = config.endpoints?.[EModelEndpoint.custom]?.[Number(key)];
    return { entry, addresses: getEndpointAddresses(endpoint ?? {}) };
  }
  if (section === 'endpoints' && key === 'groupMap') {
    const group = config.endpoints?.[EModelEndpoint.azureOpenAI]?.groupMap?.[at[3]];
    return { entry: at.slice(0, 4), addresses: getAzureGroupAddresses(group ?? {}) };
  }
  if (section === 'endpoints') {
    return { entry: at, addresses: [getProviderAddress(config, kind) ?? ''] };
  }
  if (section === 'mcpConfig') {
    return { entry, addresses: getServerAddresses(value, key) };
  }
  if (section === 'speech') {
    return { entry, addresses: getSpeechAddresses(value, key) };
  }
  if (section === 'ocr') {
    return {
      entry: [section],
      addresses: [getAddress(getText(config.ocr, 'baseURL'), OCR_ADDRESS)],
    };
  }
  if (section === 'summarization' && kind === 'parameters') {
    return { entry: [section, kind], addresses: getSummarizationAddresses(config) };
  }
  if (section === 'webSearch') {
    const urls = [...webSearchUrlApiKeys].filter(
      ([url, apiKey]) => url === kind || apiKey === kind,
    );
    return {
      entry: at,
      addresses: urls.map(([url]) =>
        getAddress(getText(config.webSearch, url), WEB_SEARCH_ADDRESSES[url] ?? ''),
      ),
    };
  }
  return { entry: at, addresses: [] };
}

/** Whether nothing at `at` is expanded from this config: Vertex AI and the groups `groupMap` holds. */
function isUnread([section, kind, key = '']: readonly string[]): boolean {
  return (
    section === 'endpoints' &&
    ((kind === EModelEndpoint.azureOpenAI && key === 'groups') ||
      (kind === EModelEndpoint.anthropic && key.startsWith('vertex')))
  );
}

/** Every reference in the sections of `config` that `base` does not share. */
function collectReferences(config: AppConfig, base?: AppConfig): Reference[] {
  const references: Reference[] = [];
  for (const [section, value] of Object.entries(config)) {
    if (SKIPPED_SECTIONS.has(section) || (base && getAtPath(base, [section]) === value)) {
      continue;
    }
    visitExpandedStrings(
      value,
      (text, at) => {
        const isSecret = isEncryptedSecretPayload(text);
        if ((!isSecret && !text.includes('${')) || isUnread(at) || isOpaqueStoredSecret(at, text)) {
          return;
        }
        const names = referencedNames(isSecret ? (decryptConfigSecret(text) ?? '') : text, at);
        if (names.length === 0) {
          return;
        }
        const { entry, addresses } = getEntry(config, at);
        const used = addresses.filter((address) => address !== '');
        /** With no address to compare, only the same setting of librechat.yaml's may hold it. */
        const compared = used.length > 0 ? used : [`setting:${JSON.stringify(at)}`];
        references.push(...names.map((name) => ({ name, at, entry, addresses: compared })));
      },
      [section],
    );
  }
  return references;
}

function addPairs(
  pairs: Pairs,
  references: Iterable<Pick<Reference, 'name' | 'addresses'>>,
): Pairs {
  for (const { name, addresses } of references) {
    pairs.set(name, new Set([...(pairs.get(name) ?? []), ...addresses]));
  }
  return pairs;
}

/** The pairs librechat.yaml and the environment give (`base` is librechat.yaml's own config). */
function getOperatorPairs(base: AppConfig): Pairs {
  const pairs = addPairs(new Map(), collectReferences(base));
  for (const [provider, names] of Object.entries(PROVIDER_NAMES)) {
    const address = getProviderAddress(base, provider);
    addPairs(pairs, address ? names.map((name) => ({ name, addresses: [address] })) : []);
  }
  const listed = Object.entries(base.config?.envDestinations ?? {});
  return addPairs(
    pairs,
    listed.map(([name, addresses]) => ({ name, addresses: addresses ?? [] })),
  );
}

function toURL(address: string): URL | null {
  try {
    const url = new URL(address);
    return /^(?:https?|wss?):$/.test(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

/** Whether `address` is the listed one or below it: same scheme, host and port, and its path. */
function isWithin(listed: string, address: string): boolean {
  const [expected, actual] = [extractEnvVariable(listed), extractEnvVariable(address)];
  if (expected === actual) {
    return true;
  }
  const [parent, child] = [toURL(expected), toURL(actual)];
  /** A placeholder or an encoded separator could change the path after this comparison. */
  if (!parent || !child || parent.origin !== child.origin || /\{\{|%2f|%5c/i.test(actual)) {
    return false;
  }
  const path = parent.pathname.replace(/\/+$/, '');
  return child.pathname === path || child.pathname.startsWith(`${path}/`);
}

function isPaired({ name, addresses }: Reference, pairs: Pairs): boolean {
  const value = process.env[name]?.trim() ?? '';
  if (value === AuthType.USER_PROVIDED) {
    return true;
  }
  /** An address that is one unset variable sends nothing anywhere. */
  if (value === '' && addresses.every((address) => address === `\${${name}}`)) {
    return true;
  }
  /** A variable that holds an address may be used at that address. */
  const listed = [...(pairs.get(name) ?? []), ...(toURL(value) ? [value] : [])];
  return addresses.every((address) => listed.some((item) => isWithin(item, address)));
}

/** A location in the served config by its librechat.yaml keys, a custom endpoint by its name. */
function toYamlSegments(config: AppConfig, [section, ...rest]: readonly string[]): string[] {
  if (section === 'mcpConfig') {
    return ['mcpServers', ...rest];
  }
  if (section === 'endpoints' && rest[0] === EModelEndpoint.custom) {
    return [section, rest[0], getText(config, section, rest[0], rest[1], 'name'), ...rest.slice(2)];
  }
  return [section, ...rest];
}

/** `config` without the entry a refused reference belongs to: no reader sends anything for it. */
function withoutEntry(config: AppConfig, { at, entry }: Reference): AppConfig {
  const [section] = entry;
  const root = { ...config };
  if (section === 'mcpConfig' || section === 'speech') {
    return Object.assign(root, unsetAtPath(root, entry));
  }
  if (section === 'summarization') {
    return Object.assign(root, setAtPath(root, entry, { baseURL: REFUSED_ADDRESS }));
  }
  if (section === 'webSearch') {
    const fields = [...webSearchUrlApiKeys].filter((pair) => pair.some((key) => key === at[1]));
    const names = [at[1], ...fields.flat()];
    /** Keenable needs no key, so a blank one does not turn it off. */
    const blank = names.map((key) => [key, key === 'keenableApiUrl' ? REFUSED_ADDRESS : '']);
    return Object.assign(root, {
      webSearch: { ...config.webSearch, ...Object.fromEntries(blank) },
    });
  }
  if (entry === at) {
    return Object.assign(root, setAtPath(root, at, ''));
  }
  const refused = {
    ...asRecord(getAtPath(setAtPath(root, at, ''), entry)),
    headers: undefined,
    additionalHeaders: undefined,
    addParams: undefined,
    apiKey: REFUSED_ADDRESS,
    baseURL: REFUSED_ADDRESS,
  };
  return Object.assign(root, setAtPath(root, entry, refused));
}

/** What an operator adds to librechat.yaml to allow a refused reference, on one line. */
function getRemedy(name: string, addresses: readonly string[]): string {
  /** A query and a user name may hold a secret, and neither is compared. */
  const listed = addresses.map((address) =>
    address.replace(/[?#].*$/, '').replace(/\/\/[^/]*@/, '//'),
  );
  if (listed.some((address) => !/^(?:(?:https?|wss?):\/\/|\$\{)[^\s']+$/i.test(address))) {
    return 'If this is intended, set this entry in librechat.yaml.';
  }
  const items = listed.map((address) => `'${address}'`).join(', ');
  return `It is sent to ${listed.join(' and ')}. If this is intended, add to librechat.yaml: envDestinations: { ${name}: [${items}] }`;
}

/** The one line operators search for when a stored entry is not used. */
export function reportRefusedReference({ name, segments, addresses }: RefusedReference): void {
  warnOnce(
    `[config] ${JSON.stringify(segments.join('.'))} is not available: it was saved in the admin panel, and librechat.yaml does not pair \${${name}} with its address. The whole entry is off, with anything librechat.yaml sets for it. ${getRemedy(name, addresses)}`,
  );
}

/**
 * The merged config with every stored entry left unavailable whose `${NAME}` references are not
 * all paired with the address the entry sends them to. Asked only for what librechat.yaml's own
 * pairs do not cover: `isApproved`, whether platform admins alone saved a section (by its
 * librechat.yaml key), and `getApproved`, a merge of only the sections they saved. No other key is
 * used in place of a refused one.
 */
export function withPairedReferences(
  base: AppConfig,
  merged: AppConfig,
  options: {
    isApproved: (section: string) => boolean;
    getApproved: () => AppConfig | null;
    onRefused?: (refused: RefusedReference) => void;
  },
): AppConfig {
  const references = collectReferences(merged, base);
  if (references.length === 0) {
    return merged;
  }
  const pairs = getOperatorPairs(base);
  let refused = references.filter(
    (reference) =>
      !isPaired(reference, pairs) &&
      !(
        options.isApproved(toYamlSegments(merged, reference.at)[0]) &&
        /** The summarizer may be sent to an address the `endpoints` section holds. */
        (reference.at[0] !== 'summarization' || options.isApproved('endpoints'))
      ),
  );
  const approved = refused.length > 0 ? options.getApproved() : null;
  if (approved) {
    addPairs(pairs, collectReferences(approved, base));
    refused = refused.filter((reference) => !isPaired(reference, pairs));
  }
  for (const { name, at, addresses } of refused) {
    options.onRefused?.({ name, addresses, segments: toYamlSegments(merged, at) });
  }
  return refused.reduce(withoutEntry, merged);
}
