import { createHash } from 'node:crypto';
import { verifyAgentCardSignature } from '@a2a-js/sdk';
import { extractEnvVariable, ErrorTypes } from 'librechat-data-provider';
import {
  ClientFactory,
  RestTransportFactory,
  JsonRpcTransportFactory,
  DefaultAgentCardResolver,
} from '@a2a-js/sdk/client';
import type { A2ARuntimeOptions } from 'librechat-data-provider';
import type { AgentCard, AgentInterface } from '@a2a-js/sdk';
import type { Client } from '@a2a-js/sdk/client';
import type { A2AFetch, createA2AFetch } from './fetch';
import { SdkAgentRuntimeError } from '../sdk';
import { withReadableEvents } from './events';
import { A2ARunError } from './errors';

/** What the host lends: the only way out, and a log that keeps the remote side's words out. */
export interface A2AHost {
  createFetch: typeof createA2AFetch;
  log: (level: 'debug' | 'warn', message: string, error: unknown) => void;
}

/** A remote agent whose card was read and accepted, and the client that talks to it. */
export interface A2AAgent {
  client: Client;
  /** Its own words about itself: untrusted, plain and cut to size. */
  name: string;
  description: string;
  /** Shown to the user next to what the remote agent asks for. */
  host: string;
  /** What the card says the agent accepts, such as `image/png` or `text/*`. */
  inputModes: readonly string[];
  streaming: boolean;
  /**
   * For files the agent returned by URL, and never with our credentials. The runtime's own origins
   * may be private ones that the operator exempted. Any other address has to be public.
   */
  download: (url: URL, init?: RequestInit) => Promise<Response>;
  log: A2AHost['log'];
  /** Drops this cached agent so the next call reads the card again. */
  invalidate?: () => void;
}

type TrustedKeys = Exclude<A2ARuntimeOptions['trustedKeys'], string | undefined>;

const BINDINGS = ['JSONRPC', 'HTTP+JSON'];
const MAX_AGENTS = 200;
const MAX_NAME_CHARS = 200;
const MAX_DESCRIPTION_CHARS = 1000;
const agents = new Map<string, { expiresAt: number; agent: Promise<A2AAgent> }>();

function getCredentials({ auth }: A2ARuntimeOptions): Record<string, string> | undefined {
  if (auth.type === 'none') return undefined;
  const secret = extractEnvVariable(auth.secret);
  /** The variable is not set. Its name is no credential, and the agent must not learn it. */
  if (!secret || /\$\{[^}]+\}/.test(secret))
    throw new SdkAgentRuntimeError('sdk_runtime_unavailable');
  return auth.type === 'bearer' ? { authorization: `Bearer ${secret}` } : { [auth.header]: secret };
}

/** The interface to use: A2A 1.x, over a binding we speak, on an origin the operator allows. */
function selectInterface(
  card: AgentCard,
  { binding }: A2ARuntimeOptions,
  origins: ReadonlySet<string>,
): AgentInterface {
  const usable = (card.supportedInterfaces ?? []).filter(
    ({ url, protocolVersion }) =>
      /^1(\.|$)/.test(protocolVersion) && URL.canParse(url) && origins.has(new URL(url).origin),
  );
  for (const name of binding === 'auto' ? BINDINGS : [binding]) {
    const match = usable.find(({ protocolBinding }) => protocolBinding?.toUpperCase() === name);
    if (match) return match;
  }
  throw new SdkAgentRuntimeError('sdk_runtime_invalid');
}

/** The key that a signature says it was made with. */
function readKeyId(header: string): unknown {
  try {
    return JSON.parse(Buffer.from(header, 'base64url').toString())?.kid;
  } catch {
    return undefined;
  }
}

async function verifyCard(
  card: AgentCard,
  trusted: NonNullable<A2ARuntimeOptions['trustedKeys']>,
  fetch: A2AFetch,
): Promise<void> {
  const { keys }: TrustedKeys =
    typeof trusted === 'string' ? await (await fetch(trusted)).json() : trusted;
  /** The SDK prints a signature that fails, so it is given none but those that name our keys. */
  const signatures = (card.signatures ?? [])
    .filter(
      ({ protected: header, signature }) =>
        /^[\w-]+$/.test(`${header}${signature}`) &&
        keys.some(({ kid }) => kid === readKeyId(header)),
    )
    .map((entry) => ({ ...entry, header: undefined }));
  /** The card may name an address for its key (`jku`). It is ignored: only our keys count. */
  await verifyAgentCardSignature(async (kid) => {
    const key = keys.find((candidate) => candidate.kid === kid);
    if (!key) throw new SdkAgentRuntimeError('sdk_runtime_invalid');
    return key;
  })({ ...card, signatures });
}

const readWords = (value: unknown, limit: number): string =>
  typeof value === 'string'
    ? value
        .slice(0, 4 * limit)
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
        .trim()
        .slice(0, limit)
    : '';

const withDeadline = (fetch: A2AFetch, signal: AbortSignal): A2AFetch =>
  Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => fetch(input, { ...init, signal }),
    { preconnect: () => undefined },
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

/** Rejects structurally malformed card JSON before field reads can throw raw errors. */
function assertCardShape(card: unknown): asserts card is AgentCard {
  if (!isRecord(card)) throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
  const { capabilities, supportedInterfaces, defaultInputModes, signatures } = card;
  if (capabilities != null) {
    if (!isRecord(capabilities)) throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
    const { extensions } = capabilities;
    if (extensions != null && (!Array.isArray(extensions) || !extensions.every(isRecord))) {
      throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
    }
  }
  if (supportedInterfaces != null) {
    const valid =
      Array.isArray(supportedInterfaces) &&
      supportedInterfaces.every(
        (entry) =>
          isRecord(entry) &&
          typeof entry.url === 'string' &&
          typeof entry.protocolVersion === 'string' &&
          typeof entry.protocolBinding === 'string' &&
          (entry.tenant == null || typeof entry.tenant === 'string'),
      );
    if (!valid) throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
  }
  if (
    defaultInputModes != null &&
    (!Array.isArray(defaultInputModes) ||
      !defaultInputModes.every((mode) => typeof mode === 'string'))
  ) {
    throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
  }
  if (signatures != null && (!Array.isArray(signatures) || !signatures.every(isRecord))) {
    throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
  }
}

async function connect(
  options: A2ARuntimeOptions,
  { createFetch, log }: A2AHost,
  invalidate: () => void,
): Promise<A2AAgent> {
  const { allowedAddresses, allowInsecureHttp, connectTimeoutMs, rpcTimeoutMs, maxFileBytes } =
    options;
  const shared = {
    allowedAddresses,
    allowInsecureHttp,
    connectTimeoutMs,
    maxResponseBytes: 4 * (options.maxArtifactBytes + maxFileBytes),
  };
  const origins = new Set(
    [options.card, ...options.allowedOrigins].map((address) => new URL(address).origin),
  );
  const fetchImpl = createFetch({ ...shared, origins, credentials: getCredentials(options) });
  const files = { connectTimeoutMs, maxResponseBytes: maxFileBytes };
  const fetchOwn = createFetch({ ...shared, ...files, origins });
  const fetchPublic = createFetch(files);
  const deadline = AbortSignal.timeout(rpcTimeoutMs);
  const cardResolver = new DefaultAgentCardResolver({
    fetchImpl: withDeadline(fetchImpl, deadline),
  });

  let card: unknown;
  try {
    card = await cardResolver.resolve(options.card, '');
  } catch {
    throw new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);
  }
  assertCardShape(card);
  if (options.trustedKeys != null) {
    try {
      /** The operator chose the address of the keys, so the exemptions hold for it. */
      const fetchKeys = createFetch({ ...shared, ...files });
      await verifyCard(card, options.trustedKeys, withDeadline(fetchKeys, deadline));
    } catch {
      throw new SdkAgentRuntimeError('sdk_runtime_invalid');
    }
  }
  /**
   * We implement no extension, so one the agent insists on cannot be honored. The SDK passes the
   * card on as it came, and an agent leaves out a list that is empty.
   */
  if (card.capabilities?.extensions?.some(({ required }) => required)) {
    throw new SdkAgentRuntimeError('sdk_runtime_extension_required');
  }

  const selected = selectInterface(card, options, origins);
  const factory = new ClientFactory({
    cardResolver,
    transports: [
      new JsonRpcTransportFactory({ fetchImpl }),
      new RestTransportFactory({ fetchImpl: withReadableEvents(fetchImpl) }),
    ],
  });
  return {
    client: await factory.createFromAgentCard({ ...card, supportedInterfaces: [selected] }),
    name: readWords(card.name, MAX_NAME_CHARS),
    description: readWords(card.description, MAX_DESCRIPTION_CHARS),
    host: new URL(selected.url).host,
    inputModes: card.defaultInputModes ?? [],
    streaming: card.capabilities?.streaming === true,
    download: (url, init) => (origins.has(url.origin) ? fetchOwn : fetchPublic)(url, init),
    log,
    invalidate,
  };
}

/** Reads the agent's card, or reuses the one read less than `cardTtlMs` ago. */
export function connectA2AAgent(options: A2ARuntimeOptions, host: A2AHost): Promise<A2AAgent> {
  const key = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  const now = Date.now();
  const known = agents.get(key);
  if (known && known.expiresAt > now) return known.agent;
  if (agents.size >= MAX_AGENTS) agents.clear();

  const invalidate = () => {
    if (agents.get(key)?.agent === agent) agents.delete(key);
  };
  const agent = connect(options, host, invalidate);
  agents.set(key, { agent, expiresAt: now + options.cardTtlMs });
  agent.catch(invalidate);
  return agent;
}
