import { isSecureCodeEnvironmentControlURL } from 'librechat-data-provider';
import { normalizeBrowserEnrollmentInstance } from '@librechat/code/browser-enrollment';
import type { CodeBridgeFetch } from '../bridge';
import type { AgentSettings } from './plan';
import { createSetupBridge, SetupBridgeError } from '../setup/bridge';
import { resolveCodeWorkerEnrollmentLimit } from '../enrollment';
import { findPlane, missingCapabilities } from './plan';

const PROBE_TIMEOUT_MS = 10_000;
const PAIRING_REFUSED = 'Invalid bridge worker principal binding';
const MIN_SECRET_LENGTH = 32;

export interface CheckResult {
  ok: boolean;
  message: string;
  /** What the admin does about it, one step per line. */
  fix?: string[];
}

export interface CheckDependencies {
  /** Whether LibreChat runs in a container, where localhost is the container itself. */
  container: boolean;
  readSecret: (name: string) => string | undefined;
  signingEnabled: () => boolean;
  assertSigningReady: () => void;
  /** A request token as LibreChat signs them for its users. */
  signToken: () => Promise<string>;
  fetchImpl?: CodeBridgeFetch;
}

export function normalizeInstance(value: string): string | undefined {
  try {
    return normalizeBrowserEnrollmentInstance(value.trim());
  } catch {
    return undefined;
  }
}

/** An address without credentials, since it is stored in the file and printed. */
export function normalizeBaseURL(value: string): string | undefined {
  const address = value.trim().replace(/\/+$/, '');
  if (!isSecureCodeEnvironmentControlURL(address)) return undefined;
  const url = new URL(address);
  if (url.username || url.password || url.search || url.hash) return undefined;
  return address;
}

function codeApiSettings(tokenEnv: string, baseURL: string, browser: boolean): string[] {
  const { protocol, origin } = new URL(baseURL);
  return [
    'On Code API, set these and restart it:',
    '  CODEAPI_BRIDGE_AUTH_MODE=paired',
    '  CODEAPI_BRIDGE_DYNAMIC_WORKERS=true',
    `  CODEAPI_BRIDGE_TOKEN=<the same value as ${tokenEnv} in LibreChat's .env>`,
    ...(browser && protocol === 'https:' ? [`  CODEAPI_BRIDGE_RECOVERY_SERVER_ID=${origin}`] : []),
  ];
}

function checkSigning(deps: CheckDependencies): CheckResult {
  if (!deps.signingEnabled()) {
    return {
      ok: false,
      message: 'LibreChat does not sign its requests to Code API.',
      fix: [
        "In LibreChat's .env, set CODEAPI_JWT_ENABLED=true and a CODEAPI_JWT_PRIVATE_KEY.",
        'Steps: https://www.librechat.ai/docs/features/code_interpreter#self-hosted-jwt-authentication',
      ],
    };
  }
  try {
    deps.assertSigningReady();
    return { ok: true, message: 'LibreChat signs its requests to Code API.' };
  } catch {
    return {
      ok: false,
      message: 'The key LibreChat signs Code API requests with cannot be used.',
      fix: ["In LibreChat's .env, check CODEAPI_JWT_PRIVATE_KEY and CODEAPI_JWT_ALGORITHM."],
    };
  }
}

/** Node's code for the failure, such as ENOTFOUND. The message is left out: it may hold the URL. */
function failureCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error == null) return undefined;
  if ('name' in error && error.name === 'TimeoutError') return 'timeout';
  const cause = 'cause' in error ? error.cause : undefined;
  if (typeof cause !== 'object' || cause == null || !('code' in cause)) return undefined;
  return typeof cause.code === 'string' && /^[A-Z_]+$/.test(cause.code) ? cause.code : undefined;
}

function isLoopbackAddress(address: string): boolean {
  return /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(address).hostname);
}

async function checkHealth(
  baseURL: string,
  fetchImpl: CodeBridgeFetch,
  container: boolean,
): Promise<CheckResult> {
  try {
    const response = await fetchImpl(`${baseURL}/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true, message: 'Code API answers.' };
    return {
      ok: false,
      message: `Code API answered ${response.status} on ${baseURL}/health.`,
      fix: [
        response.status === 404
          ? 'Check the address. It usually ends in /v1.'
          : 'Look at the Code API log. It may still be starting, or cannot reach Redis.',
      ],
    };
  } catch (error) {
    const code = failureCode(error);
    return {
      ok: false,
      message: `Code API does not answer at ${baseURL}${code == null ? '' : ` (${code})`}.`,
      fix: [
        'Check that it is running and that this machine can reach the address.',
        ...(code != null && /CERT|SELF_SIGNED/.test(code)
          ? [
              'Its certificate is not trusted here. NODE_EXTRA_CA_CERTS can name your own authority.',
            ]
          : []),
        ...(container && isLoopbackAddress(baseURL)
          ? ['In Docker, localhost is this container. Use an https:// address it can reach.']
          : []),
      ],
    };
  }
}

/**
 * Asks for a pairing that Code API always refuses, because its binding is empty. The refusal tells
 * whether people's computers may pair; nothing is created.
 */
async function acceptsComputers(
  baseURL: string,
  token: string,
  fetchImpl: CodeBridgeFetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${baseURL}/bridge/pairings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ workerId: 'librechat-setup-check', binding: null }),
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.status !== 400) return false;
    const body = (await response.json()) as { error?: unknown } | null;
    return body?.error === PAIRING_REFUSED;
  } catch {
    return false;
  }
}

async function checkBridge(
  { baseURL, tokenEnv, browser }: { baseURL: string; tokenEnv: string; browser: boolean },
  token: string,
  fetchImpl: CodeBridgeFetch,
): Promise<CheckResult[]> {
  const settings = codeApiSettings(tokenEnv, baseURL, browser);
  try {
    await createSetupBridge(fetchImpl).capabilities(baseURL, token);
    return [
      { ok: true, message: 'Code API accepts the admin secret and personal computers.' },
      { ok: true, message: 'Code API is ready for approval in the browser.' },
    ];
  } catch (error) {
    const status = error instanceof SetupBridgeError ? error.status : 503;
    if (status === 401) {
      return [
        {
          ok: false,
          message: 'Code API refused the admin secret.',
          fix: [`CODEAPI_BRIDGE_TOKEN on Code API must be the same value as ${tokenEnv} here.`],
        },
      ];
    }
    if (status !== 404 && status !== 502) {
      return [{ ok: false, message: 'Code API is not set up for computers.', fix: settings }];
    }
  }
  if (!(await acceptsComputers(baseURL, token, fetchImpl))) {
    return [
      { ok: false, message: 'Code API does not accept personal computers yet.', fix: settings },
    ];
  }
  const pairs = {
    ok: true,
    message: 'Code API accepts the admin secret and personal computers.',
  };
  if (!browser) return [pairs];
  const { protocol, origin } = new URL(baseURL);
  return [
    pairs,
    {
      ok: false,
      message: 'Code API is not ready for approval in the browser.',
      fix: [
        protocol === 'https:'
          ? `On Code API, set CODEAPI_BRIDGE_RECOVERY_SERVER_ID=${origin} and restart it.`
          : 'Approval in the browser needs an https:// address for Code API.',
      ],
    },
  ];
}

/**
 * Reads which workspace features Code API has, once with a token LibreChat signed and once with a
 * made-up one. Only a Code API that trusts LibreChat refuses just the second.
 */
async function checkTrust(
  baseURL: string,
  deps: CheckDependencies,
  fetchImpl: CodeBridgeFetch,
): Promise<CheckResult[]> {
  const ask = async (token: string): Promise<number> => {
    const response = await fetchImpl(`${baseURL}/workspace-tools/capabilities`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  };
  let signed: number;
  let unknown: number;
  try {
    [signed, unknown] = await Promise.all([
      deps.signToken().then(ask),
      ask('librechat-setup-check'),
    ]);
  } catch {
    return [
      {
        ok: false,
        message: 'Whether Code API trusts LibreChat could not be checked.',
        fix: ['Run this again. If it stays, look at the Code API log.'],
      },
    ];
  }
  if (signed === 401) {
    return [
      {
        ok: false,
        message: 'Code API refuses the requests LibreChat signs.',
        fix: [
          "On Code API, set CODEAPI_JWT_PUBLIC_KEY to the public half of LibreChat's key, and",
          'CODEAPI_JWT_KID, CODEAPI_JWT_ISSUER and CODEAPI_JWT_AUDIENCE as in LibreChat.',
          'Then restart it.',
        ],
      },
    ];
  }
  if (unknown === 200) {
    return [
      {
        ok: false,
        message: 'Code API does not check who is calling, so it refuses commands on computers.',
        fix: [
          'On Code API, remove LOCAL_MODE=true, set CODEAPI_JWT_PUBLIC_KEY and CODEAPI_JWT_KID',
          "to match LibreChat's key, and restart it.",
        ],
      },
    ];
  }
  if (signed !== 200 || unknown !== 401) {
    return [
      {
        ok: false,
        message: `Code API answered ${signed === 200 ? unknown : signed} when asked whether it trusts LibreChat.`,
        fix: ['Check that Code API is up to date and look at its log.'],
      },
    ];
  }
  return [{ ok: true, message: 'Code API trusts requests from LibreChat.' }];
}

function checkCapabilities(written?: readonly string[]): CheckResult {
  const missing = missingCapabilities(written);
  if (missing.length === 0) return { ok: true, message: 'Agents may use connected computers.' };
  return {
    ok: false,
    message: 'Agents may not use connected computers yet.',
    fix: [`In librechat.yaml, add to endpoints.agents.capabilities: ${missing.join(', ')}`],
  };
}

/** Checks everything people need to connect a computer. Reads only: nothing is created or changed. */
export async function checkSetup(
  agents: AgentSettings | undefined,
  deps: CheckDependencies,
): Promise<CheckResult[]> {
  const sessions = agents?.statefulCodeSessions;
  const plane = findPlane(sessions);
  const signing = checkSigning(deps);
  if (plane?.pairing == null) {
    return [
      { ok: false, message: 'librechat.yaml does not let people connect computers yet.' },
      signing,
    ];
  }
  const results: CheckResult[] = [
    { ok: true, message: 'librechat.yaml lets people connect computers.' },
    checkCapabilities(agents?.capabilities),
    signing,
  ];
  const { enabled, maxPerUser } = sessions?.principalWorkers ?? {};
  if (resolveCodeWorkerEnrollmentLimit({ enabled, maxPerUser }) === 0) {
    results[0] = {
      ok: false,
      message: 'librechat.yaml has personal computers switched off (principalWorkers).',
    };
  }
  const setup = sessions?.principalWorkers?.browserSetup;
  const browser = setup?.enabled === true;
  if (browser && normalizeInstance(setup.instance) !== setup.instance) {
    results.push({
      ok: false,
      message: "LibreChat's address for approval in the browser cannot be used.",
      fix: ['It must be the https:// address people open, without a slash at the end.'],
    });
  }
  const { tokenEnv } = plane.pairing;
  const baseURL = normalizeBaseURL(plane.baseURL);
  if (baseURL == null) {
    results.push({
      ok: false,
      message: 'The Code API address cannot be used.',
      fix: ['It needs https://, or http:// on this same machine, and no sign-in details in it.'],
    });
    return results;
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const token = deps.readSecret(tokenEnv)?.trim();
  if (!token) {
    results.push({
      ok: false,
      message: `The admin secret ${tokenEnv} is not set.`,
      fix: [
        'Make one with: openssl rand -hex 32',
        `In LibreChat's .env, set ${tokenEnv} to it.`,
        ...codeApiSettings(tokenEnv, baseURL, browser),
      ],
    });
    results.push(await checkHealth(baseURL, fetchImpl, deps.container));
    return results;
  }
  if (token.length < MIN_SECRET_LENGTH) {
    results.push({
      ok: false,
      message: `The admin secret ${tokenEnv} is too short.`,
      fix: ['Make a new one with: openssl rand -hex 32', 'Set it here and on Code API.'],
    });
  }
  const health = await checkHealth(baseURL, fetchImpl, deps.container);
  results.push(health);
  if (health.ok) {
    const [bridge, trust] = await Promise.all([
      checkBridge({ baseURL, tokenEnv, browser }, token, fetchImpl),
      signing.ok ? checkTrust(baseURL, deps, fetchImpl) : [],
    ]);
    results.push(...bridge, ...trust);
  }
  return results;
}
