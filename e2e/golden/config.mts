import path from 'node:path';
import type { Setup } from './server.mts';
import { AUDIENCE, EXCHANGE_SCOPES, TRADED } from './idp.mts';

/** The model endpoint; its provider is scripted (`provider.mts`). */
export const PROVIDER = 'Golden';
/** A provider that gets the person's own token (`Setup.needed`). */
export const COMPANY = 'Company';
/** The same provider behind Anthropic's protocol. */
export const NATIVE = 'Golden Messages';
/** The same provider again, which wants the reasoning of earlier tool calls back. */
export const THINKING = 'Golden Thinking';
/** The same provider, called with a key of the person's own (`Setup.stored`). */
export const OWN = 'Golden Own';

/** A word that the content filter keeps from the model, where a setup has one. */
export const BLOCKED = 'BLOCKED';

/** The same for a word that only memories are filtered for. */
export const UNWANTED = 'UNWANTED';

/** What a rule in `audit` reports, where a setup has one, and an address it finds. */
export const REPORTED = {
  rule: 'golden_address',
  label: 'Golden address',
  regex: '[a-z.]+@example\\.org',
  address: 'ada.lovelace@example.org',
} as const;

/** The model spec and the agent it names, where a setup enforces model specs. */
export const OFFERED = { spec: 'golden-offered', agent: 'agent_golden_offered' };

/** Turns are scripted per model, so each role in a case has a model of its own. */
export const MODELS = {
  main: 'golden-main',
  child: 'golden-child',
  other: 'golden-other',
  title: 'golden-title',
  native: 'golden-native',
  /** What an agent on the native protocol is changed to. */
  successor: 'golden-native-successor',
  thinker: 'golden-thinker',
} as const;

/**
 * What a count needs of the server, and no other run does (`Setup.counted`): the leader no longer
 * renews its lease, a timer that would land in counted turns, and roles stay cached for the
 * longest the app allows, longer than a count takes. `count.mts` refuses to count without them.
 */
export const COUNTED = {
  env: { LEADER_RENEW_INTERVAL: '3600', LEADER_LEASE_DURATION: '7200' },
  /* The TTL applies only to an enabled cache; without change streams nothing else is started. */
  config: { roleCache: { enabled: true, changeStreamsEnabled: false, ttlMs: 300_000 } },
} as const;

/** Names a token of the person's sign-in, in an environment variable of the web process only. */
export const SPLIT = { GOLDEN_SPLIT: '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' };

/** MCP servers that are programs (`program.mjs`), each given something else. */
function createPrograms(log: string) {
  const program = (name: string, given: string, rest = {}) => ({
    type: 'stdio',
    command: process.execPath,
    args: [path.join(import.meta.dirname, 'program.mjs')],
    env: { PROGRAM_LOG: log, PROGRAM_NAME: name, GIVEN: given },
    ...rest,
  });
  const value = { GOLDEN_VALUE: { title: 'Value', description: 'A saved value' } };
  return {
    shared: program('shared', 'nothing'),
    personal: program('personal', '{{GOLDEN_VALUE}} {{LIBRECHAT_USER_EMAIL}}', {
      customUserVars: value,
      startup: false,
    }),
    tokened: program('tokened', '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}', { startup: false }),
    turned: program('turned', '{{LIBRECHAT_BODY_CONVERSATIONID}}', { startup: false }),
    split: program('split', '${GOLDEN_SPLIT}', { startup: false }),
  };
}

/** Rules that only report, for what a turn sends to the model. */
function createReported() {
  const { rule: id, label, regex } = REPORTED;
  const customPatterns = [{ id, label, regex, category: 'email' }];
  const pii = { action: 'audit', starterPatterns: [], customPatterns };
  return { messages: { pii }, files: { pii }, toolArguments: { pii } };
}

/** A person's text reaches the model without the addresses in it. */
const REDACTED = {
  messages: { pii: { action: 'redact', starterPatterns: ['email_address'] } },
} as const;

/** MCP servers that a person signs in to. */
const SIGNED_IN = new Set(['locked', 'renewed']);

/** Computers that a person connects, and whether a command on one needs an approval. */
export const MACHINES = { open: 'allow', strict: 'ask' } as const;

/** Agents of this runtime answer on another system. */
export const PARTNER = 'partner';

/** The whole server configuration. Written as JSON, which is also YAML. */
export function createConfig(
  urls: {
    provider: string;
    mcp: string;
    partner?: string;
    identity?: { issuer: string };
    service?: { issuer: string };
    machine?: string;
  },
  {
    approvalSeconds,
    runEndMs,
    liveChars,
    audited,
    limited,
    filtered,
    reported,
    redacted,
    fixed,
    slack,
    discord,
    delegated,
    exhibits,
    signIn,
    needed,
    shown,
    counted,
    code,
    hook,
    stable,
    labelled,
    timed,
    enforced,
    stored,
    holds,
    granted,
    guarded,
    rare,
    asking,
    bounded,
    personal,
    priced,
    search,
    programs,
  }: Setup,
  runHost?: {
    url: string;
    webUrl: string;
    tokenFile: string;
    ticketGraceMs: number;
    startWithinMinutes?: number;
  },
): Record<string, unknown> {
  const { host } = new URL(urls.mcp);
  const server = (path: string, headers?: Record<string, string>, initTimeout?: number) => ({
    type: 'streamable-http',
    url: `${urls.mcp}/${path}`,
    startup: false,
    ...(!SIGNED_IN.has(path) && { requiresOAuth: false }),
    ...(headers && { headers }),
    ...(initTimeout !== undefined && { initTimeout }),
  });
  return {
    version: '1.3.11',
    cache: true,
    ...(counted && COUNTED.config),
    ...(enforced && {
      modelSpecs: {
        enforce: true,
        list: [
          {
            name: OFFERED.spec,
            label: 'Golden',
            preset: { endpoint: 'agents', agent_id: OFFERED.agent },
          },
        ],
      },
    }),
    ...(urls.identity && {
      backgroundSignIn: {
        enabled: true,
        runs: ['apiKeys', 'automations', 'channels'],
        ...(needed && { require: 'whenNeeded' }),
      },
    }),
    ...(audited && { audit: { toolDecisions: true } }),
    sessionHandoff: true,
    ...((exhibits || bounded) && {
      exhibits: {
        enabled: true,
        origin: { url: 'http://artifacts.localhost' },
        ...(signIn && { live: { enabled: true } }),
        /* Every run of a measurement saves more than a hundred, all for one person. */
        ...(shown && { maxPerUser: 1_000_000 }),
      },
    }),
    /* A test file uploads more, all for one person, than a person may. */
    rateLimits: { fileUploads: { ipMax: 10_000, userMax: 10_000 } },
    ...(limited && { balance: { enabled: true, startBalance: 10_000_000 } }),
    ...(bounded && {
      memory: {
        personalize: true,
        ...(personal && { agent: { enabled: true, provider: PROVIDER, model: MODELS.other } }),
      },
    }),
    ...(filtered && {
      memory: { personalize: true },
      filters: {
        agentInstructions: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'golden', label: 'blocked word', regex: BLOCKED }],
          },
        },
        memories: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'golden', label: 'unwanted word', regex: UNWANTED }],
          },
        },
        ...(asking && {
          toolArguments: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'golden', label: 'blocked word', regex: BLOCKED }],
            },
          },
        }),
      },
    }),
    ...(reported && { filters: createReported() }),
    ...(redacted && { filters: REDACTED }),
    interface: {
      remoteAgents: { use: true, create: true },
      schedules: {
        use: true,
        minIntervalMinutes: 1,
        ...(granted && { mcpConsent: { enabled: true } }),
        ...(fixed && { fixed: true, fixedDispatch: true }),
      },
      multiConvo: true,
      ...(granted && { agentEvents: { use: true, create: true } }),
      ...(rare && { usageStats: true }),
      ...(priced && { contextCost: true }),
    },
    ...((stored || bounded) && {
      actions: {
        allowedAddresses: [urls.provider, ...(urls.service ? [urls.service.issuer] : [])].map(
          (url) => new URL(url).host,
        ),
      },
    }),
    mcpSettings: { allowedDomains: [urls.mcp], allowedAddresses: [host] },
    mcpServers: {
      ...(programs && createPrograms(programs)),
      plain: server('plain'),
      ...(asking && { asking: { ...server('asking'), protocol: 'auto' } }),
      /* Nothing answers here; abort retry backoff quickly instead of waiting 6s per connect. */
      gone: server('gone', undefined, 500),
      /* Local mock answers in a few ms (or after a 300ms hold); fail fast when marked down. */
      bound: server(
        'bound',
        {
          'X-Golden-User': '{{LIBRECHAT_USER_ID}}',
          'X-Golden-Agent': '{{LIBRECHAT_AGENT_ID}}',
          'X-Golden-Conversation': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
          'X-Golden-Message': '{{LIBRECHAT_BODY_MESSAGEID}}',
        },
        1500,
      ),
      parented: server('parented', {
        'X-Golden-Conversation': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
        'X-Golden-Parent': '{{LIBRECHAT_BODY_PARENTMESSAGEID}}',
      }),
      ...(urls.identity && {
        exchanged: { ...server('exchanged'), obo: { scopes: EXCHANGE_SCOPES } },
        traded: { ...server('traded'), obo: { grant_type: 'token-exchange', audience: TRADED } },
      }),
      /* Both get the person's own token: as the bearer, and in a header of their own. */
      ...(needed && {
        bearing: server('bearing', { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' }),
        named: server('named', { 'X-Person': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' }),
      }),
      locked: {
        ...server('locked'),
        requiresOAuth: true,
        oauth: {
          authorization_url: `${urls.mcp}/authorize`,
          token_url: `${urls.mcp}/token`,
          client_id: 'golden',
        },
      },
      /* Its person says on which host it is. */
      ...(bounded && {
        placed: {
          ...server('placed'),
          url: `http://{{GOLDEN_HOST}}:${new URL(urls.mcp).port}/placed`,
          customUserVars: { GOLDEN_HOST: { title: 'Host', description: 'Where it is' } },
        },
      }),
      ...(stored && {
        valued: {
          ...server('valued', { 'X-Golden-Value': '{{GOLDEN_VALUE}}' }),
          customUserVars: { GOLDEN_VALUE: { title: 'Value', description: 'A saved value' } },
        },
        renewed: {
          ...server('renewed'),
          requiresOAuth: true,
          oauth: {
            authorization_url: `${urls.mcp}/authorize`,
            token_url: `${urls.mcp}/grant`,
            client_id: 'golden',
          },
        },
      }),
    },
    ...(guarded && { agentPlugins: { requireGuards: true } }),
    endpoints: {
      ...(stored && { allowedAddresses: [new URL(urls.provider).host] }),
      agents: {
        ...(runHost && { host: runHost }),
        ...(holds && { redisGenerationLease: { startWithinMs: 75_000 } }),
        ...((granted || bounded) && { events: { enabled: true } }),
        ...(slack && {
          channels: { enabled: true, ...(slack === 'webhook' && { transport: 'webhook' }) },
        }),
        ...(discord && {
          channels: {
            enabled: true,
            discord: {
              enabled: true,
              gateway: { enabled: true },
              worker: { placement: 'external' },
            },
          },
        }),
        capabilities: [
          'deferred_tools',
          'subagents',
          'subagent_graphs',
          'actions',
          'tools',
          'chain',
          'artifacts',
          'artifact_tools',
          'ask_user_question',
          'run_in_background',
          'skills',
          ...(labelled ? ['tool_intents'] : []),
          ...(search ? ['file_search'] : []),
          ...(filtered || bounded ? ['memory'] : []),
          ...(code || personal ? ['execute_code'] : []),
          ...(personal ? ['stateful_code_sessions'] : []),
          ...(rare || bounded ? ['agent_builder'] : []),
          ...(bounded ? ['schedule'] : []),
        ],
        ...(rare && {
          builder: {
            create: { fields: ['name', 'provider', 'model'] },
            update: { fields: ['description'] },
          },
        }),
        ...(bounded && {
          builder: {
            create: { fields: ['name', 'provider', 'model'] },
            update: { fields: ['description', 'instructions', 'tools'] },
          },
          sessionReads: true,
        }),
        fileSharing: { enabled: true },
        ...(urls.machine && {
          statefulCodeSessions: {
            allowedEnvironments: ['conversation'],
            environments: Object.entries(MACHINES).map(([id, commands]) => ({
              id,
              name: id,
              type: 'attached',
              baseURL: urls.machine,
              ...(id === 'open' && { default: true }),
              owner: 'deployment',
              pairing: { workerId: id, tokenEnv: 'GOLDEN_MACHINE_TOKEN' },
              configSchema: {
                permissions: { commandExecution: { allowed: ['allow', 'ask'], default: commands } },
              },
            })),
          },
        }),
        ...(urls.partner && {
          sdkRuntimes: {
            [PARTNER]: {
              label: 'Partner',
              a2a: { card: urls.partner, allowedAddresses: [new URL(urls.partner).host] },
              roles: ['ADMIN', 'USER'],
            },
          },
        }),
        ...(stable && { promptCache: { stableContext: true } }),
        ...(timed && { promptMessageTimestamps: true }),
        ...(approvalSeconds && { checkpointer: { ttl: approvalSeconds } }),
        ...(liveChars != null && { liveAnswer: { maxRunChars: liveChars } }),
        ...(runEndMs != null && { backgroundTasks: { runEndWaitMs: runEndMs } }),
        remoteApi: {
          background: { enabled: true },
          a2a: { enabled: true },
          ...(delegated && { integrations: { mode: 'delegated' } }),
          ...(urls.identity && {
            auth: { oidc: { enabled: true, issuer: urls.identity.issuer, audience: AUDIENCE } },
          }),
        },
        sessionSend: true,
        /* With approvals on, the results of a batch are passed on together. */
        toolApproval: {
          enabled: !exhibits || code,
          mode: 'bypass',
          ask: [
            'mcp:plain:guarded',
            ...(stored ? ['guardedStock_action_*'] : []),
            ...(bounded ? ['create_agent', 'update_agent'] : []),
          ],
          /* The name that `127.0.0.1` has in the tools of an action. */
          ...(stored && { deny: ['deniedStock_action_MTI3LjAuMC'] }),
          ...(rare && { agentModes: true, allow: ['create_agent', 'update_agent'] }),
          ...(bounded && {
            deny: ['mcp:parented:ec*'],
            hooks: [{ module: path.join(import.meta.dirname, 'rule.cjs') }],
          }),
          ...(hook && {
            hooks: [
              {
                module: path.join(import.meta.dirname, 'hook.cjs'),
                matcher: '^echo_mcp_plain$',
                options: { file: hook },
              },
            ],
          }),
        },
      },
      custom: [
        {
          name: PROVIDER,
          apiKey: 'golden-provider-key',
          baseURL: urls.provider,
          models: { default: Object.values(MODELS), fetch: false },
          titleConvo: false,
          modelDisplayLabel: PROVIDER,
        },
        {
          name: NATIVE,
          provider: 'anthropic',
          apiKey: 'golden-provider-key',
          baseURL: new URL(urls.provider).origin,
          models: { default: [MODELS.native, MODELS.successor], fetch: false },
          titleConvo: false,
          modelDisplayLabel: NATIVE,
        },
        {
          name: THINKING,
          apiKey: 'golden-provider-key',
          baseURL: urls.provider,
          models: { default: [MODELS.thinker], fetch: false },
          titleConvo: false,
          modelDisplayLabel: THINKING,
          customParams: { includeReasoningHistory: true },
        },
        ...(needed
          ? [
              {
                name: COMPANY,
                apiKey: 'golden-provider-key',
                baseURL: urls.provider,
                headers: { 'X-Person': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
                models: { default: [MODELS.main], fetch: false },
                titleConvo: false,
                modelDisplayLabel: COMPANY,
              },
            ]
          : []),
        ...(stored
          ? [
              {
                name: OWN,
                apiKey: 'user_provided',
                baseURL: urls.provider,
                models: { default: [MODELS.other], fetch: false },
                titleConvo: false,
                modelDisplayLabel: OWN,
              },
            ]
          : []),
      ],
    },
  };
}
