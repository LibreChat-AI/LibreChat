import { getTenantId } from '@librechat/data-schemas';
import { channelConfigSchema } from 'librechat-data-provider';
import type {
  AppConfig,
  IUser,
  AgentChannelRecord,
  ChannelRunRecord,
} from '@librechat/data-schemas';
import type { ChannelConfig } from 'librechat-data-provider';
import type { Request } from 'express';
import type {
  ChannelWorkerSettings,
  ChannelPolicySubject,
  ChannelFeedbackPolicySnapshot,
} from './settings';
import type { TextPolicy } from '~/protection/private/redact';
import type { GetAppConfigOptions } from '~/app/service';
import type { ServerRequest } from '~/types/http';
import { isLangfuseTracingEnabled } from '~/langfuse/policy';
import { channelWorkerSettings } from './settings';
import { readTextPolicy } from '~/agents/policy';

export interface ChannelApplicationPolicyDependencies {
  readAppConfig: (options?: GetAppConfigOptions) => Promise<AppConfig>;
  findUser: (query: { _id: string }) => Promise<IUser | null>;
  isPrincipalActive: (userId: string) => Promise<boolean>;
}
export interface ChannelApplicationPolicy {
  config: (user?: IUser) => Promise<ChannelConfig>;
  workerSettings: () => Promise<ChannelWorkerSettings>;
  requestConfig: (req: Request, channel?: AgentChannelRecord) => Promise<ChannelConfig>;
  appConfig: (tenantId: string, principalId?: string) => Promise<AppConfig>;
  runConfig: (run: ChannelRunRecord) => Promise<AppConfig>;
  /** What the filters say about a person's text. Asks for nothing that this request read already. */
  textPolicy: (tenantId: string, principalId: string) => Promise<TextPolicy>;
  traceConfig: (run: ChannelRunRecord) => Promise<AppConfig['langfuse']>;
  feedbackPolicy: (owner: ChannelPolicySubject) => Promise<ChannelFeedbackPolicySnapshot | null>;
}
/** Longer than a request takes from its check of the person to the text it stores. */
const KNOWN_MS = 5_000;
const KNOWN_MAX = 1_000;

const applicationTenant = (tenantId?: string | null): string | undefined =>
  tenantId === '_' ? undefined : tenantId || undefined;

/** Application policy is resolved in the canonical tenant and includes current principal overrides. */
export function createChannelApplicationPolicy(
  deps: ChannelApplicationPolicyDependencies,
): ChannelApplicationPolicy {
  /** Whom the last requests acted for, so that the same request does not read the person again. */
  const known = new Map<string, { options: GetAppConfigOptions; at: number }>();
  function remember(userId: string, options: GetAppConfigOptions): void {
    known.delete(userId);
    known.set(userId, { options, at: Date.now() });
    const [oldest] = known.keys();
    if (known.size > KNOWN_MAX) known.delete(oldest);
  }
  async function userConfig(user?: IUser): Promise<AppConfig> {
    const tenantId = applicationTenant(getTenantId());
    if (!user) return deps.readAppConfig({ tenantId, failClosed: true });
    if (applicationTenant(user.tenantId) !== tenantId)
      throw new Error('Channel principal tenant changed');
    const options = {
      tenantId,
      userId: String(user._id),
      role: user.role || undefined,
      idOnTheSource: user.idOnTheSource,
      failClosed: true,
    };
    remember(options.userId, options);
    return deps.readAppConfig(options);
  }
  async function ownerConfig(tenantId: string, principalId?: string): Promise<AppConfig> {
    if (applicationTenant(tenantId) !== applicationTenant(getTenantId()))
      throw new Error('Channel policy tenant changed');
    if (!principalId) return userConfig();
    const user = await deps.findUser({ _id: principalId });
    if (!user || String(user._id) !== principalId)
      throw new Error('Channel policy principal unavailable');
    return userConfig(user);
  }
  return {
    workerSettings: async () =>
      channelWorkerSettings(
        (await deps.readAppConfig({ baseOnly: true, failClosed: true })).endpoints?.agents
          ?.channels,
      ),
    config: async (user) =>
      channelConfigSchema.parse((await userConfig(user)).endpoints?.agents?.channels ?? {}),
    requestConfig: async (req, channel) => {
      const config = channel
        ? await ownerConfig(channel.tenantId || '_', channel.createdBy)
        : await userConfig((req as ServerRequest).user);
      return channelConfigSchema.parse(config.endpoints?.agents?.channels ?? {});
    },
    appConfig: ownerConfig,
    runConfig: (run) => ownerConfig(run.tenantId, run.principal.userId),
    textPolicy: async (tenantId, principalId) => {
      const entry = known.get(principalId);
      const current =
        entry != null &&
        Date.now() - entry.at < KNOWN_MS &&
        entry.options.tenantId === applicationTenant(tenantId) &&
        entry.options.tenantId === applicationTenant(getTenantId());
      return readTextPolicy(
        await (current ? deps.readAppConfig(entry.options) : ownerConfig(tenantId, principalId)),
      );
    },
    traceConfig: async (run) => (await ownerConfig(run.tenantId, run.principal.userId)).langfuse,
    feedbackPolicy: async (owner) => {
      if (applicationTenant(owner.tenantId) !== applicationTenant(getTenantId()))
        throw new Error('Channel policy tenant changed');
      if (!(await deps.isPrincipalActive(owner.userId))) return null;
      const appConfig = await ownerConfig(owner.tenantId, owner.userId);
      const config = channelConfigSchema.parse(appConfig.endpoints?.agents?.channels ?? {});
      if (!config.enabled || appConfig.interfaceConfig?.feedback === false) return null;
      return { appConfig, centralTraceExportEnabled: isLangfuseTracingEnabled() };
    },
  };
}
