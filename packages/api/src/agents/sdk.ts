import { z } from 'zod';
import { resolve } from 'node:path';
import { Run } from '@librechat/agents';
import { createRequire } from 'node:module';
import { extractEnvVariable } from 'librechat-data-provider';
import { createRemoteSdkRun } from '@librechat/agents/runtime';
import type {
  Agent,
  A2ARuntimeOptions,
  SdkRuntimeBinding,
  TAgentsEndpoint,
} from 'librechat-data-provider';
import type {
  RemoteSdkOptions,
  SdkAgentIdentity,
  RemoteSdkResumeState,
} from '@librechat/agents/runtime';
import type { RunConfig } from '@librechat/agents';
import type { SdkFileSession } from './remoteSdk/attachments';
import type { SdkModelHost } from './remoteSdk/builder';
export type { SdkAgentIdentity } from '@librechat/agents/runtime';

export interface SdkAgentRuntime {
  protocolVersion: 1;
  /** Retain the host config's handlers, hooks, signal, and run identity. */
  createRun(input: {
    config: RunConfig;
    identity: SdkAgentIdentity;
  }): ReturnType<typeof Run.create>;
}

export type SdkAgentRuntimeLoader = (module: string) => unknown;

type AgentBinding = Pick<Agent, 'id' | 'sdk_runtime' | 'subagents'>;
type RuntimeConfig = Pick<NonNullable<TAgentsEndpoint>, 'sdkRuntimes'>;
export type A2ARegistration = {
  binding: SdkRuntimeBinding;
  a2a: A2ARuntimeOptions;
  module?: never;
  remote?: never;
};
type SdkRegistration = { binding: SdkRuntimeBinding } & (
  | { module: string; remote?: never; a2a?: never }
  | { module?: never; remote: RemoteSdkOptions; a2a?: never }
);

export const SDK_AGENT_RUNTIME_UNAVAILABLE_MESSAGE =
  'The SDK agent runtime is unavailable for this request.';

export class SdkAgentRuntimeError extends Error {
  constructor(
    public readonly code:
      | 'sdk_runtime_unavailable'
      | 'sdk_runtime_forbidden'
      | 'sdk_runtime_composition_unsupported'
      | 'sdk_runtime_invalid'
      | 'sdk_runtime_policy_unsupported'
      | 'sdk_runtime_tools_unsupported'
      | 'sdk_runtime_extension_required'
      | 'sdk_runtime_identity_mismatch',
  ) {
    super(SDK_AGENT_RUNTIME_UNAVAILABLE_MESSAGE);
    this.name = 'SdkAgentRuntimeError';
  }
}

const runtimeModuleSchema = z.object({
  protocolVersion: z.literal(1),
  createRun: z.custom<SdkAgentRuntime['createRun']>((value) => typeof value === 'function'),
});

// Only operator configuration chooses modules. Node caches modules; no per-turn filesystem scan.
const requireRuntime = (module: string): unknown =>
  createRequire(resolve(process.cwd(), 'package.json'))(module);

/** Classifies binding rejection at the legacy duplicate/restore error boundary. */
export function getSdkAgentWriteErrorStatus(error: unknown): number {
  return error instanceof z.ZodError &&
    error.issues.some((issue) => issue.path[0] === 'sdk_runtime')
    ? 400
    : 500;
}

/**
 * Whether the model that a run prepares is the one that answers. A remote runtime calls a model of
 * its own unless the operator gives it ours, so it never sees the parameters of the agent.
 */
export function answersWithConfiguredModel(
  { sdk_runtime }: Pick<Agent, 'sdk_runtime'>,
  endpoint: RuntimeConfig | undefined,
): boolean {
  if (sdk_runtime == null) return true;
  const runtime = new Map(Object.entries(endpoint?.sdkRuntimes ?? {})).get(sdk_runtime.id);
  if (runtime == null) return false;
  return 'module' in runtime || ('remote' in runtime && runtime.remote.hostModel === true);
}

/** Applies an explicit write only after the operator has enabled its execution binding. */
export function applySdkAgentBindingWrite(
  patch: { sdk_runtime?: SdkRuntimeBinding | null },
  binding: SdkRuntimeBinding | null | undefined,
  endpoint: RuntimeConfig | undefined,
  role: string | undefined,
): void {
  if (binding === undefined) return;
  if (binding != null) {
    try {
      resolveSdkAgentBinding([{ id: '', sdk_runtime: binding }], endpoint, role);
    } catch (error) {
      if (!(error instanceof SdkAgentRuntimeError)) throw error;
      throw new z.ZodError([{ code: 'custom', path: ['sdk_runtime'], message: error.message }]);
    }
  }
  patch.sdk_runtime = binding;
}

export function resolveSdkAgentBinding(
  agents: readonly AgentBinding[],
  endpoint: RuntimeConfig | undefined,
  role: string | undefined,
  modelProtectionActive = false,
  hostPolicySupported = false,
): SdkRegistration | A2ARegistration | undefined {
  if (!agents.some((agent) => agent.sdk_runtime != null)) return undefined;
  const binding = agents[0]?.sdk_runtime;
  if (agents.length !== 1 || binding == null || agents[0]?.subagents?.enabled === true) {
    throw new SdkAgentRuntimeError('sdk_runtime_composition_unsupported');
  }
  const configured = Object.prototype.hasOwnProperty.call(endpoint?.sdkRuntimes ?? {}, binding.id)
    ? endpoint?.sdkRuntimes?.[binding.id]
    : undefined;
  if (binding.protocolVersion !== 1 || configured == null) {
    throw new SdkAgentRuntimeError('sdk_runtime_unavailable');
  }
  if (role == null || !configured.roles.includes(role)) {
    throw new SdkAgentRuntimeError('sdk_runtime_forbidden');
  }
  if ('a2a' in configured) {
    if (modelProtectionActive) throw new SdkAgentRuntimeError('sdk_runtime_policy_unsupported');
    return { binding, a2a: configured.a2a };
  }
  if (
    'remote' in configured &&
    modelProtectionActive &&
    !(configured.remote.hostModel && hostPolicySupported)
  ) {
    throw new SdkAgentRuntimeError('sdk_runtime_policy_unsupported');
  }
  return 'module' in configured
    ? { binding, module: configured.module }
    : { binding, remote: configured.remote };
}

/** Dispatch an already-authorized agent through its operator-installed SDK factory. */
export async function createSdkAgentRun({
  registration,
  config,
  identity,
  signal,
  resumeState,
  modelHost,
  files,
  loadModule = requireRuntime,
  onStart,
}: {
  registration: SdkRegistration | A2ARegistration;
  config: RunConfig;
  identity: Omit<SdkAgentIdentity, 'runtimeId' | 'runId'>;
  signal?: AbortSignal;
  resumeState?: RemoteSdkResumeState;
  modelHost?: SdkModelHost;
  files?: SdkFileSession;
  loadModule?: SdkAgentRuntimeLoader;
  onStart?: (agentId: string) => void;
}): ReturnType<typeof Run.create> {
  signal?.throwIfAborted();
  if (!identity.agentId || !identity.userId) {
    throw new SdkAgentRuntimeError('sdk_runtime_identity_mismatch');
  }
  const boundIdentity = Object.freeze({
    ...identity,
    runId: config.runId,
    runtimeId: registration.binding.id,
  });
  // SDK runtimes can execute without a host model. Observe the actual
  // stream entry point, leaving creation and resume outside collection.
  function observe(run: Awaited<ReturnType<typeof Run.create>>) {
    if (!onStart) return run;
    const process = run.processStream.bind(run);
    run.processStream = (...args) => {
      const [input, options] = args;
      if (
        !signal?.aborted &&
        !options?.signal?.aborted &&
        'messages' in input &&
        input.messages?.length
      ) {
        onStart?.(boundIdentity.agentId);
      }
      return process(...args);
    };
    return run;
  }
  /** A remote A2A agent has a run of its own, which `createRun` builds. */
  if (registration.a2a != null) throw new SdkAgentRuntimeError('sdk_runtime_invalid');
  if (registration.remote != null) {
    if (
      (registration.remote.hostModel && !modelHost) ||
      (registration.remote.hostFiles && !files)
    ) {
      throw new SdkAgentRuntimeError('sdk_runtime_unavailable');
    }
    return observe(
      await createRemoteSdkRun({
        config,
        identity: boundIdentity,
        resumeState,
        hostServices: {
          ...(registration.remote.hostModel
            ? modelHost?.bind(config, boundIdentity, signal)
            : undefined),
          ...(registration.remote.hostFiles
            ? { files: files?.bind(boundIdentity, signal) }
            : undefined),
        },
        remote: { ...registration.remote, secret: extractEnvVariable(registration.remote.secret) },
      }),
    );
  }
  let runtime: SdkAgentRuntime;
  try {
    runtime = runtimeModuleSchema.parse(loadModule(registration.module));
  } catch {
    throw new SdkAgentRuntimeError('sdk_runtime_invalid');
  }
  const run = await runtime.createRun({
    config,
    identity: Object.freeze({
      ...identity,
      runId: config.runId,
      runtimeId: registration.binding.id,
    }),
  });
  if (!(run instanceof Run) || run.id !== config.runId) {
    throw new SdkAgentRuntimeError('sdk_runtime_identity_mismatch');
  }
  return observe(run);
}
