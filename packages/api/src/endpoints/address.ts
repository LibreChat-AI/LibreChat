import { Providers } from '@librechat/agents';
import { logger } from '@librechat/data-schemas';
import {
  Time,
  ErrorTypes,
  EModelEndpoint,
  extractEnvVariable,
  normalizeEndpointName,
} from 'librechat-data-provider';
import type { TEndpoint, TAzureConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AxiosRequestConfig } from 'axios';
import type { Dispatcher } from 'undici';
import type { BlockedDestinationHandler, BlockedDestinationReason } from '~/auth/agent';
import type { DispatcherTimeoutOptions } from '~/utils/proxy';
import type { AzureOptions } from '~/types/azure';
import {
  getDeploymentNames,
  isHostFromDeployment,
  diffAzureGroupBinding,
  getDestinationValues,
  destinationOptionsChanged,
  getChangedCustomEndpointBinding,
} from '~/app/rebinding';
import {
  probeDestination,
  createSSRFSafeAgents,
  createSSRFSafeDispatcher,
  createSSRFSafeProxyFetch,
  createSSRFSafeNodeProxyAgent,
} from '~/auth/agent';
import { genAzureEndpoint, getAzureTargetURL, constructAzureInstanceBasePath } from '~/utils/azure';
import { getEffectivePort, isAddressAllowed, isSSRFTarget } from '~/auth/domain';
import { getProxyUrlForUrl } from '~/utils/proxy';
import { isUserProvided } from '~/utils/common';

/**
 * An endpoint address in a stored config document (a tenant, role, group or user override) must be
 * public, unless the operator lists its host and port in `endpoints.allowedAddresses`, which only
 * librechat.yaml sets. An address in librechat.yaml or the environment is the operator's own and
 * is not checked. Which of the two an address is follows from comparing what is served with the
 * untouched librechat.yaml copy (`AppConfig.config`), which no stored document can write; without
 * that copy an address counts as stored.
 */

/** A slow resolver must not hold up a chat: past this the check at connect time decides alone. */
const PROBE_WAIT_MS = 2_000;
const VERDICT_TTL_MS = Time.ONE_MINUTE;
const REPORT_TTL_MS = Time.TEN_MINUTES;
const MAX_ENTRIES = 1_000;

/** The label operators see for an address `summarization.parameters` holds. */
export const SUMMARIZATION_ADDRESS = 'summarization';

/** The Azure host names an instance name may stand for; anything else could name another host. */
export const AZURE_INSTANCE_NAME: RegExp =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.(?:openai|cognitiveservices|services\.ai)\.azure\.(?:com|us|cn))?$/i;

/**
 * The address of a stored entry the merge left unavailable (`~/app/destinations`), which was
 * logged there. Nothing connects to it, and every check of a stored address refuses it.
 */
export const REFUSED_ADDRESS = 'about:refused';

interface Destination {
  host: string;
  port: string;
  url: string;
}

interface StoredEndpoint {
  name: string;
  urls: string[];
}

/** How a stored Azure group is named to operators. */
export function getAzureGroupLabel(group: string): string {
  return `${EModelEndpoint.azureOpenAI}/${group}`;
}

/** Where a URL leads, or `null` when it is none, or a `${VAR}` in it still hides its host or port. */
function toDestination(value: string): Destination | null {
  const fill = (text: string) => new URL(value.replace(/\$\{[^}]*\}/g, text));
  try {
    const url = fill('a');
    if (url.origin !== fill('b').origin) {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return {
      url: value,
      host: url.hostname,
      port: getEffectivePort(url.protocol, url.port),
    };
  } catch {
    return null;
  }
}

/**
 * Whether a host is internal by the way it is written, without resolving it: a private address, a
 * name reserved for internal use, or a name without a domain, which only a local resolver knows.
 */
function isWrittenInternal(
  { host, port }: Destination,
  allowedAddresses?: string[] | null,
): boolean {
  if (isAddressAllowed(host, allowedAddresses, port)) {
    return false;
  }
  const bare = host.replace(/\.+$/, '');
  return isSSRFTarget(bare) || !/[.:]/.test(bare);
}

/** `host:port` of a URL whose host is internal as written and not exempted, else `null`. */
export function getInternalAddress(url: string, allowedAddresses?: string[] | null): string | null {
  const destination = toDestination(url);
  return destination != null && isWrittenInternal(destination, allowedAddresses)
    ? `${destination.host}:${destination.port}`
    : null;
}

/** Whether a URL is OpenAI's own, the one stored address `OPENAI_ORGANIZATION` may be sent to. */
export function isOpenAIHost(url: string | null | undefined): boolean {
  const host = toDestination(url ?? '')?.host;
  return host === 'openai.com' || host?.endsWith('.openai.com') === true;
}

const reported = new Map<string, number>();

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= MAX_ENTRIES) {
    map.delete(map.keys().next().value ?? '');
  }
  map.set(key, value);
}

/** Logs a warning at most once in {@link REPORT_TTL_MS}, however many requests meet its cause. */
export function warnOnce(message: string): void {
  const now = Date.now();
  if (now - (reported.get(message) ?? -Infinity) < REPORT_TTL_MS) {
    return;
  }
  reported.delete(message);
  remember(reported, message, now);
  logger.warn(message);
}

/** The one line operators search for, whichever request met the address. */
export function reportBlockedAddress(
  endpoint: string,
  host: string,
  port: string,
  reason: BlockedDestinationReason,
): void {
  const address = `${host}:${port}`;
  const cause =
    reason === 'private'
      ? `its address ${address} is private`
      : `this server cannot resolve its address ${address}, which only the proxy could check`;
  warnOnce(
    `[endpoints] ${JSON.stringify(endpoint)} is not available: ${cause}, and it was saved in the admin panel, not in librechat.yaml. If this address is intended, add "${address}" to endpoints.allowedAddresses in librechat.yaml.`,
  );
}

/** Reports what the connect-time check refuses for `endpoint`. */
export function getBlockedReporter(endpoint: string): BlockedDestinationHandler {
  return (host, port, reason) => reportBlockedAddress(endpoint, host, port, reason);
}

async function getBlockedReason(
  destination: Destination,
  allowedAddresses?: string[] | null,
): Promise<BlockedDestinationReason | null> {
  if (isWrittenInternal(destination, allowedAddresses)) {
    return 'private';
  }
  let timer: NodeJS.Timeout | undefined;
  const reason = await Promise.race([
    probeDestination(destination.host.replace(/^\[|\]$/g, ''), destination.port, allowedAddresses),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROBE_WAIT_MS);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  /** Without a proxy a name nobody resolves is an outage, which fails as any other endpoint's. */
  return reason === 'unresolved' && !getProxyUrlForUrl(destination.url) ? null : reason;
}

async function isBlocked(
  { name, urls }: StoredEndpoint,
  allowedAddresses?: string[] | null,
): Promise<boolean> {
  if (urls.includes(REFUSED_ADDRESS)) {
    return true;
  }
  const destinations = urls.flatMap((url) => toDestination(url) ?? []);
  const reasons = await Promise.all(
    destinations.map((destination) => getBlockedReason(destination, allowedAddresses)),
  );
  reasons.forEach((reason, index) => {
    if (reason != null) {
      const { host, port } = destinations[index];
      reportBlockedAddress(name, host, port, reason);
    }
  });
  return reasons.some((reason) => reason != null);
}

/** The failure a chat shows as "this endpoint is not available", without the address. */
export function createBlockedAddressError(): Error {
  return new Error(JSON.stringify({ type: ErrorTypes.ENDPOINT_ADDRESS_BLOCKED }));
}

/**
 * The result of work a chat turn can do without, or `null` when that work needs an endpoint whose
 * stored address is refused (which has been logged). Any other failure still rejects.
 */
export async function skipBlockedEndpoint<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof Error && error.message === createBlockedAddressError().message) {
      return null;
    }
    throw error;
  }
}

/** Rejects with {@link createBlockedAddressError} when a stored endpoint may not be reached. */
export async function assertStoredAddress(
  name: string,
  urls: string[],
  allowedAddresses?: string[] | null,
): Promise<void> {
  if (await isBlocked({ name, urls }, allowedAddresses)) {
    throw createBlockedAddressError();
  }
}

/**
 * Routes an axios request to a stored address: the address is checked again as it connects, behind
 * the configured proxy too, and a redirect is not followed.
 */
export function guardStoredRequest<T extends AxiosRequestConfig>(
  options: T,
  url: string | URL,
  allowedAddresses?: string[] | null,
): T {
  const proxy = getProxyUrlForUrl(url);
  options.proxy = false;
  options.maxRedirects = 0;
  if (proxy) {
    const agent = createSSRFSafeNodeProxyAgent(proxy, allowedAddresses);
    options.httpAgent = agent;
    options.httpsAgent = agent;
    return options;
  }
  return Object.assign(
    options,
    createSSRFSafeAgents(allowedAddresses, null, { blockLiteralHosts: true }),
  );
}

/**
 * The first of `urls` that is internal as written, reported for `endpoint`: for callers that
 * cannot wait for a name to resolve, whose connection is checked again when it opens.
 */
export function hasInternalAddress(
  endpoint: string,
  urls: string[],
  allowedAddresses?: string[] | null,
): boolean {
  if (urls.includes(REFUSED_ADDRESS)) {
    return true;
  }
  const internal = urls
    .flatMap((url) => toDestination(url) ?? [])
    .filter((destination) => isWrittenInternal(destination, allowedAddresses));
  for (const { host, port } of internal) {
    reportBlockedAddress(endpoint, host, port, 'private');
  }
  return internal.length > 0;
}

/**
 * `headers` without those librechat.yaml configures, which belong to the operator's own
 * addresses and are not sent to one a stored document set.
 */
export function withoutConfiguredHeaders(
  headers: Record<string, string> | undefined,
  ...configured: Array<Partial<Record<string, string>> | undefined>
): Record<string, string> | undefined {
  if (headers == null) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([name, value]) => !configured.some((entries) => entries?.[name] === value),
    ),
  );
}

type StoredFetchOptions = RequestInit & { dispatcher?: Dispatcher };

/**
 * What a model client needs to reach a stored address: each connection is checked as it opens,
 * behind the configured proxy too, and a redirect is not followed. `target` replaces the URL of
 * every proxied request.
 */
export function getStoredTransport({
  endpoint,
  url,
  target,
  timeouts,
  allowedAddresses,
}: {
  endpoint: string;
  url: string;
  target?: () => string | undefined;
  timeouts?: DispatcherTimeoutOptions;
  allowedAddresses?: string[] | null;
}): { proxy?: string; fetch?: typeof fetch; fetchOptions: StoredFetchOptions } {
  const onBlocked = getBlockedReporter(endpoint);
  const proxy = getProxyUrlForUrl(url);
  if (proxy) {
    return {
      proxy,
      fetch: createSSRFSafeProxyFetch({
        proxy,
        target,
        timeouts,
        onBlocked,
        allowedAddresses,
      }) as unknown as typeof fetch,
      fetchOptions: { redirect: 'error' },
    };
  }
  return {
    fetchOptions: {
      dispatcher: createSSRFSafeDispatcher(allowedAddresses, timeouts, onBlocked),
      redirect: 'error',
    },
  };
}

/** The clients whose connections can be guarded, by the options that hold their address. */
const GUARDED_SUMMARY_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  [Providers.OPENAI]: ['baseURL'],
  [Providers.AZURE]: ['baseURL'],
  [Providers.OPENROUTER]: ['baseURL'],
  [Providers.ANTHROPIC]: ['baseURL', 'anthropicApiUrl'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The client options of a summarizer whose address `summarization.parameters` takes from a stored
 * document, guarded like any other stored address, or `null` when no summary may be sent there.
 * `parameters` is that section with its variables expanded, `options` what the summarizer's client
 * is built from and `inherited` the agent's own options it falls back to.
 */
export function guardSummarizationOptions({
  provider,
  options,
  inherited,
  parameters,
  allowedAddresses,
}: {
  provider: string;
  options: Record<string, unknown> | undefined;
  inherited: Record<string, unknown> | undefined;
  parameters: Record<string, unknown> | undefined;
  allowedAddresses?: string[] | null;
}): Record<string, unknown> | undefined | null {
  const urls = getDestinationValues(parameters).filter(
    (value) => value === REFUSED_ADDRESS || toDestination(value) != null,
  );
  if (urls.length === 0) {
    return options;
  }
  if (hasInternalAddress(SUMMARIZATION_ADDRESS, urls, allowedAddresses)) {
    return null;
  }
  const guarded = GUARDED_SUMMARY_OPTIONS[provider] ?? [];
  const unguarded = Object.entries(parameters ?? {}).find(
    ([key, value]) =>
      key !== 'configuration' &&
      !guarded.includes(key) &&
      getDestinationValues({ [key]: value }).some((url) => urls.includes(url)),
  );
  if (guarded.length === 0 || unguarded != null) {
    warnOnce(
      `[endpoints] Summaries are off: "summarization.parameters.${unguarded?.[0] ?? 'configuration'}" was saved in the admin panel, and the address of the ${JSON.stringify(provider)} client can only be set in librechat.yaml.`,
    );
    return null;
  }
  if (provider === Providers.ANTHROPIC) {
    const url = parameters?.anthropicApiUrl;
    if (typeof url !== 'string' || !urls.includes(url)) {
      return options;
    }
    const source = options?.clientOptions ?? inherited?.clientOptions;
    const clientOptions = isRecord(source) ? source : {};
    const headers = isRecord(clientOptions.defaultHeaders) ? clientOptions.defaultHeaders : {};
    const { fetch, fetchOptions } = getStoredTransport({
      endpoint: SUMMARIZATION_ADDRESS,
      url,
      allowedAddresses,
    });
    return {
      ...options,
      clientOptions: {
        ...clientOptions,
        fetch,
        fetchOptions,
        baseURL: url,
        /** The protocol's own headers only: the others belong to the address they came with. */
        defaultHeaders: Object.fromEntries(
          Object.entries(headers).filter(([name]) => /^anthropic-/i.test(name)),
        ),
      },
    };
  }
  const configuration = isRecord(options?.configuration) ? options.configuration : undefined;
  const url = configuration?.baseURL;
  const fetchOptions = configuration?.fetchOptions;
  if (typeof url !== 'string' || !urls.includes(url)) {
    return options;
  }
  if (isRecord(fetchOptions) && fetchOptions.redirect === 'error') {
    return options;
  }
  const transport = getStoredTransport({ endpoint: SUMMARIZATION_ADDRESS, url, allowedAddresses });
  return {
    ...options,
    configuration: {
      ...configuration,
      fetch: transport.fetch,
      fetchOptions: transport.fetchOptions,
    },
  };
}

type AzureGroup = NonNullable<TAzureConfig['groupMap'][string]>;

/** Whether a stored document decides where a served custom endpoint's requests go. */
export function isStoredEndpoint(
  appConfig: AppConfig | undefined,
  endpoint: Partial<TEndpoint>,
): boolean {
  const name = normalizeEndpointName(endpoint.name ?? '');
  const configured = appConfig?.config?.endpoints?.[EModelEndpoint.custom];
  return !(Array.isArray(configured) ? configured : []).some(
    (entry) =>
      normalizeEndpointName(entry?.name ?? '') === name &&
      getChangedCustomEndpointBinding({ ...entry }, { ...endpoint }).length === 0,
  );
}

/** Where a custom endpoint's client may be pointed, as written: its base URL and `addParams`. */
export function getEndpointAddresses({ baseURL, addParams }: Partial<TEndpoint>): string[] {
  return [baseURL ?? '', ...getDestinationValues(addParams)];
}

/** Every URL a custom endpoint's client may be pointed at, with its variables expanded. */
export function getEndpointURLs(endpoint: Partial<TEndpoint>): string[] {
  return getEndpointAddresses(endpoint).map(extractEnvVariable);
}

/** Whether a stored document decides where a served Azure group's requests go. */
export function isStoredAzureGroup(
  appConfig: AppConfig | undefined,
  name: string,
  group: AzureGroup,
): boolean {
  const configured = appConfig?.config?.endpoints?.[EModelEndpoint.azureOpenAI]?.groups;
  return !(Array.isArray(configured) ? configured : []).some(
    (entry) =>
      entry?.group === name && diffAzureGroupBinding({ ...entry }, { ...group }).length === 0,
  );
}

/** The environment's base URL for Azure groups without one of their own; never a user's address. */
export function getSharedAzureBaseURL(): string | undefined {
  const baseURL = process.env.AZURE_OPENAI_BASEURL;
  return isUserProvided(baseURL) ? undefined : baseURL;
}

/** The host an Azure instance name stands for, as written: the name may be a variable. */
export function getAzureInstanceAddress(instanceName: string): string {
  const instance = extractEnvVariable(instanceName);
  const url = genAzureEndpoint({
    azureOpenAIApiInstanceName: instance,
    azureOpenAIApiDeploymentName: '',
  });
  return url.split(instance).join(instanceName);
}

/**
 * Where an Azure group's requests go whatever their deployment, as written. `shared` is the base
 * URL of a group without its own. A deployment that is part of the host is added to the address,
 * which then equals only that of a group with the same deployments.
 */
export function getAzureGroupAddresses(
  group: Partial<Pick<AzureGroup, 'baseURL' | 'instanceName' | 'addParams'>>,
  shared: string = getSharedAzureBaseURL() ?? '',
): string[] {
  const { instanceName } = group;
  const baseURL = group.baseURL || shared;
  if (!baseURL && !instanceName) {
    return [];
  }
  const [fixed] = baseURL.split('${DEPLOYMENT_NAME}');
  /** Read with its variables expanded, since it may be a full hostname, and then shown as written. */
  const instance = extractEnvVariable(instanceName ?? '');
  const target = getAzureTargetURL(fixed, { azureOpenAIApiInstanceName: instance });
  const url = instance ? target.split(instance).join(instanceName) : target;
  const options = getDestinationValues(group.addParams);
  if (isHostFromDeployment(baseURL)) {
    return [`${baseURL} ${getDeploymentNames({ ...group })}`, ...options];
  }
  /** For a resource's name alone the chat client reads this first, and the Responses API does not. */
  const isNamed =
    !baseURL && !constructAzureInstanceBasePath({ azureOpenAIApiInstanceName: instance });
  const chat = (isNamed && process.env.AZURE_OPENAI_BASE_PATH) || url;
  /** The Responses API is asked for beside the deployments, not below them. */
  const responses = url.replace(/\/deployments(?:\/[^?#]*)?(?=[?#]|$)/, '/v1');
  return [...new Set([chat, responses]), ...options];
}

/**
 * The URLs a stored Azure group sends its requests to. Without a base URL its instance name is the
 * host: `null` when that is not an Azure resource's name, so it could name any host.
 */
export function getAzureGroupURLs(
  baseURL: string | null | undefined,
  azureOptions: AzureOptions,
): string[] | null {
  if (baseURL) {
    return [getAzureTargetURL(baseURL, azureOptions)];
  }
  const instance = azureOptions.azureOpenAIApiInstanceName ?? '';
  if (AZURE_INSTANCE_NAME.test(instance)) {
    return [getAzureTargetURL(undefined, azureOptions)];
  }
  warnOnce(
    `[endpoints] "${EModelEndpoint.azureOpenAI}" is not available for a group saved in the admin panel: its instance name ${JSON.stringify(instance)} is not the name of an Azure resource.`,
  );
  return null;
}

/** Whether a stored document decides an address in `summarization.parameters`. */
export function isStoredSummarization(
  appConfig: AppConfig | undefined,
  parameters: Record<string, unknown> | undefined,
): boolean {
  return destinationOptionsChanged(appConfig?.config?.summarization?.parameters, parameters);
}

/** The served custom endpoints whose address a stored document set, with that address. */
function getStoredEndpoints(appConfig: AppConfig | null | undefined): StoredEndpoint[] {
  const custom = appConfig?.endpoints?.[EModelEndpoint.custom];
  return (Array.isArray(custom) ? custom : [])
    .filter((entry) => entry?.name && isStoredEndpoint(appConfig ?? undefined, entry))
    .map((entry) => ({
      name: normalizeEndpointName(entry.name ?? ''),
      urls: getEndpointURLs(entry),
    }));
}

/** The other addresses a stored document set: Azure groups and the summarizer. */
function getStoredClients(appConfig: AppConfig): StoredEndpoint[] {
  const stored: StoredEndpoint[] = [];
  const groups = appConfig.endpoints?.[EModelEndpoint.azureOpenAI]?.groupMap ?? {};
  for (const [name, group] of Object.entries(groups)) {
    /** Without one of its own a group uses the environment's base URL, the operator's if it is fixed. */
    const shared = group?.baseURL ? undefined : getSharedAzureBaseURL();
    if (
      group != null &&
      toDestination(shared ?? '') == null &&
      isStoredAzureGroup(appConfig, name, group)
    ) {
      const urls = getAzureGroupURLs(extractEnvVariable(group.baseURL ?? shared ?? ''), {
        azureOpenAIApiInstanceName: extractEnvVariable(group.instanceName ?? ''),
        azureOpenAIApiDeploymentName: group.deploymentName,
      });
      stored.push({ name: getAzureGroupLabel(name), urls: urls ?? [] });
    }
  }
  const parameters = appConfig.summarization?.parameters;
  if (isStoredSummarization(appConfig, parameters)) {
    stored.push({
      name: SUMMARIZATION_ADDRESS,
      urls: getDestinationValues(parameters).map(extractEnvVariable),
    });
  }
  return stored;
}

const verdicts = new Map<string, { at: number; blocked: Promise<boolean> }>();

/** {@link isBlocked}, answered from memory for a minute: for lists and logs, not for requests. */
function getRecentVerdict(
  endpoint: StoredEndpoint,
  allowedAddresses?: string[] | null,
): Promise<boolean> {
  const key = JSON.stringify([endpoint.name, endpoint.urls, allowedAddresses ?? null]);
  const known = verdicts.get(key);
  if (known != null && Date.now() - known.at < VERDICT_TTL_MS) {
    return known.blocked;
  }
  const blocked = isBlocked(endpoint, allowedAddresses);
  verdicts.delete(key);
  remember(verdicts, key, { at: Date.now(), blocked });
  return blocked;
}

/** Whether the stored address of anything but a model endpoint is refused, reported as `name`. */
export function isStoredAddressBlocked(
  name: string,
  url: string,
  allowedAddresses?: string[] | null,
): Promise<boolean> {
  return getRecentVerdict({ name, urls: [url] }, allowedAddresses);
}

/** The names of the custom endpoints a config serves whose stored address is refused. */
export async function getBlockedEndpoints(
  appConfig: AppConfig | null | undefined,
): Promise<Set<string>> {
  const stored = getStoredEndpoints(appConfig);
  const allowedAddresses = appConfig?.endpoints?.allowedAddresses;
  const blocked = await Promise.all(
    stored.map((endpoint) => getRecentVerdict(endpoint, allowedAddresses)),
  );
  return new Set(stored.filter((_, index) => blocked[index]).map(({ name }) => name));
}

/** Whether a request names a custom endpoint whose stored address is refused. */
export async function isEndpointBlocked(
  appConfig: AppConfig | null | undefined,
  endpoint: string,
): Promise<boolean> {
  const name = normalizeEndpointName(endpoint);
  const stored = getStoredEndpoints(appConfig).filter((entry) => entry.name === name);
  const allowedAddresses = appConfig?.endpoints?.allowedAddresses;
  const blocked = await Promise.all(
    stored.map((entry) => getRecentVerdict(entry, allowedAddresses)),
  );
  return blocked.some(Boolean);
}

/** Reports every stored address a loaded config is refused, before a user meets one. */
export function reportStoredAddresses(appConfig: AppConfig): void {
  const allowedAddresses = appConfig.endpoints?.allowedAddresses;
  for (const entry of [...getStoredEndpoints(appConfig), ...getStoredClients(appConfig)]) {
    void getRecentVerdict(entry, allowedAddresses);
  }
}
