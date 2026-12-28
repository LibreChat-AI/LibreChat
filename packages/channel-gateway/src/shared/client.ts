import { z } from 'zod';
import {
  channelGatewayWirePolicySchema,
  sharedSlackGatewayWirePolicySchema,
  tenantIdSchema,
} from 'librechat-data-provider';
import type {
  SharedSlackGatewayBootstrap,
  SharedSlackRoute,
  SharedSlackRouteLookup,
  SharedSlackAppSecurity,
  SharedSlackSignedRequest,
  SharedSlackSigner,
  SlackHomeSnapshot,
  SlackAgentSwitchResult,
} from 'librechat-data-provider';
import type { SharedGatewayConfig } from '../config';
import { slackHomeSnapshotSchema, slackAgentSwitchResultSchema } from '../client';
import { ServiceClient } from '../transport';

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\w-]+$/);
const bootstrapSchema = z.object({
  gateway: channelGatewayWirePolicySchema,
  messageAdapter: z.boolean().default(false),
  workers: sharedSlackGatewayWirePolicySchema,
});
const appSecuritySchema = z.object({
  tenantId: tenantIdSchema,
  appId: identifier,
  signingSecret: z.string().min(1).max(512),
});
const signerSchema = z.discriminatedUnion('signed', [
  z.object({ signed: z.literal(false), held: z.boolean().optional() }),
  z.object({ signed: z.literal(true), appId: identifier.optional() }),
]);
const scopeSchema = z.object({ tenantId: tenantIdSchema, channelId: identifier });
const workspaceSchema = z.object({
  tenantId: tenantIdSchema.optional(),
  workspaceId: identifier,
  appId: identifier,
  teamId: identifier,
  teamName: z.string().min(1).max(256),
  botUserId: identifier,
  status: z.literal('active'),
  revision: identifier,
  scopes: z.array(z.string()),
});
const routeSchema = z.discriminatedUnion('kind', [
  scopeSchema.extend({ kind: z.literal('bound'), workspaceId: identifier }),
  z.object({
    kind: z.enum(['unmapped', 'retired_thread']),
    workspace: workspaceSchema,
    botToken: z.string().startsWith('xoxb-').min(6).max(512),
  }),
]);
const root = '/api/channels/service/workspaces';

export class WorkspaceClient extends ServiceClient {
  constructor(
    readonly config: SharedGatewayConfig,
    transport: typeof fetch = fetch,
  ) {
    super(config, transport);
  }
  async bootstrap(signal?: AbortSignal): Promise<SharedSlackGatewayBootstrap> {
    /* The server puts addresses without an app ID in a manifest only after this check-in. */
    const result = bootstrapSchema.parse(
      await this.request<unknown>(`${root}?tenantAddresses=1`, undefined, signal),
    );
    if (
      result.gateway.transport !== 'webhook' ||
      (this.config.SLACK_TRANSPORT && this.config.SLACK_TRANSPORT !== 'webhook')
    )
      throw new Error('Shared Slack workspaces require webhook transport');
    return result;
  }
  async app(
    tenantId: string,
    appId: string,
    signal?: AbortSignal,
  ): Promise<SharedSlackAppSecurity> {
    const result = appSecuritySchema.parse(
      await this.request<unknown>(`${root}/app`, { tenantId, appId }, signal),
    );
    if (result.tenantId !== tenantId || result.appId !== appId)
      throw new Error('Slack application scope changed');
    return result;
  }
  async signer(input: SharedSlackSignedRequest, signal?: AbortSignal): Promise<SharedSlackSigner> {
    /* Says that this gateway answers a held check; a server that does not hold any ignores it. */
    return signerSchema.parse(
      await this.request<unknown>(`${root}/signer?heldChecks=1`, input, signal),
    );
  }
  async route(
    tenantId: string,
    lookup: SharedSlackRouteLookup,
    signal?: AbortSignal,
  ): Promise<SharedSlackRoute> {
    return routeSchema.parse(
      await this.request<unknown>(`${root}/resolve`, { ...lookup, tenantId }, signal),
    );
  }
  async discover(
    limit: number,
    signal?: AbortSignal,
  ): Promise<Array<{ tenantId: string; channelId: string }>> {
    return z
      .array(scopeSchema)
      .max(limit)
      .parse(await this.request<unknown>(`${root}/discover`, { limit }, signal));
  }
  async lifecycle(
    tenantId: string,
    appId: string,
    teamId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request(`${root}/lifecycle`, { tenantId, appId, teamId }, signal, true);
  }
  async home(
    tenantId: string,
    input: { appId: string; teamId: string; externalUserId: string },
    signal?: AbortSignal,
  ): Promise<SlackHomeSnapshot> {
    return slackHomeSnapshotSchema.parse(
      await this.request<unknown>(`${root}/home`, { tenantId, ...input }, signal),
    );
  }
  async switchAgent(
    tenantId: string,
    input: {
      appId: string;
      teamId: string;
      externalUserId: string;
      channelId?: string;
      query?: string;
      reset?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<SlackAgentSwitchResult> {
    return slackAgentSwitchResultSchema.parse(
      await this.request<unknown>(`${root}/agent`, { tenantId, ...input }, signal),
    );
  }
}
