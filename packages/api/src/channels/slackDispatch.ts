import { z } from 'zod';
import {
  logger,
  getTenantId,
  runAsSystem,
  tenantStorage,
  isTenantIsolationStrict,
} from '@librechat/data-schemas';
import {
  tenantIdSchema,
  sharedSlackRouteLookupSchema,
  channelGatewayWirePolicySchema,
  CHANNEL_GATEWAY_POLICY_VERSION,
} from 'librechat-data-provider';
import type {
  SlackWorkspaceStorage,
  SlackDispatchStorage,
  SlackRouteStorage,
  SlackUserPreferenceStorage,
  AgentChannelMethods,
  AllMethods,
} from '@librechat/data-schemas';
import type { SharedSlackRoute, SharedSlackSigner } from 'librechat-data-provider';
import type { Request, Response, RequestHandler } from 'express';
import type { createSlackWorkspaceSettingsReader } from './workspaceRuntime';
import type { SlackGatewayPulse } from './workspaceAdmin';
import type { SlackWorkspaceFetch } from './workspaces';
import type { ChannelAuthority } from './authority';
import { signsSlackRequest, isPlainAddressCheck } from './signing';
import { decryptCredential } from '~/crypto/credentials';
import { acceptsChannelServiceToken } from './service';
import { getSafeErrorMetadata } from '~/utils/errors';
import { readSlackJSON } from './workspaces';

const installation = sharedSlackRouteLookupSchema.shape;
/* A tenant segment taken from a callback address, which `holdsApps` judges. */
const addressedTenant = z.string().min(1).max(128);
/* A shortcut names no app, so each app of its team costs a decryption and a signature. */
const TEAM_APP_LIMIT = 10;
const scopeInput = z.object({ tenantId: addressedTenant, appId: installation.appId });
const routeInput = sharedSlackRouteLookupSchema.safeExtend({ tenantId: tenantIdSchema });
const lifecycleInput = z
  .object({ tenantId: tenantIdSchema, appId: installation.appId, teamId: installation.teamId })
  .strict();
const signedInput = z
  .object({
    tenantId: addressedTenant,
    appId: installation.appId.optional(),
    teamId: installation.teamId.optional(),
    timestamp: z.string().regex(/^\d{1,12}$/),
    signature: z.string().regex(/^v0=[a-f0-9]{64}$/),
    body: z.string().max(2 * 1024 * 1024),
    addressCheck: z.boolean(),
  })
  .strict();
const credentialStatus = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  team_id: z.string().optional(),
  user_id: z.string().optional(),
});
const invalidCredentials = new Set([
  'invalid_auth',
  'not_authed',
  'token_revoked',
  'token_expired',
  'account_inactive',
]);

/**
 * Whether a tenant can have saved apps. The system tenant never does, and a server in strict
 * isolation keeps none outside a tenant.
 */
function holdsApps(tenantId: string): boolean {
  if (tenantId === '_') return !isTenantIsolationStrict();
  return tenantIdSchema.safeParse(tenantId).success;
}

export interface SlackDirectory {
  hasAgent: (id: string) => Promise<boolean>;
  owners: (ids: string[]) => Promise<Set<string>>;
}

export function createSlackDirectory(
  db: Pick<AllMethods, 'findAgentIdentity' | 'findUsers'>,
): SlackDirectory {
  return {
    hasAgent: async (id) => (await db.findAgentIdentity(id)) != null,
    owners: async (ids) => {
      const users = await db.findUsers({ _id: { $in: ids } }, '_id');
      return new Set(users.map((user) => String(user._id)));
    },
  };
}

interface SlackDispatchDependencies extends SlackDirectory {
  readSettings: ReturnType<typeof createSlackWorkspaceSettingsReader>;
  workspaces: SlackWorkspaceStorage;
  dispatch: SlackDispatchStorage;
  routes: SlackRouteStorage;
  preferences?: SlackUserPreferenceStorage;
  authority?: Pick<ChannelAuthority, 'resolveWorkspaceActor' | 'canViewAgent'>;
  channels: AgentChannelMethods;
  serviceToken: () => string | undefined;
  fetch: SlackWorkspaceFetch;
  /** Records the gateway's check-in and a team's events for the workspace status. */
  pulse?: Pick<SlackGatewayPulse, 'beat'>;
  now?: () => number;
  markEvent?: (workspaceId: string, unstamped?: boolean) => void;
  logError: (
    metadata: ReturnType<typeof getSafeErrorMetadata> & {
      appId?: string;
      reason?: 'signing_secret_unreadable';
    },
  ) => void;
}

/** Trusted gateway operations resolve a signed Slack installation before entering its tenant. */
export function createSlackDispatchHandlers(deps: SlackDispatchDependencies): {
  bootstrap: RequestHandler;
  app: RequestHandler;
  signer: RequestHandler;
  resolve: RequestHandler;
  discover: RequestHandler;
  lifecycle: RequestHandler;
} {
  type Settings = Awaited<ReturnType<typeof deps.readSettings>>;
  type AppSettings = Settings & { app: NonNullable<Settings['app']> };
  let readiness: Promise<void> | undefined;
  const prepare = () => {
    readiness ??= runAsSystem(() => deps.dispatch.ready()).catch((error) => {
      readiness = undefined;
      throw error;
    });
    return readiness;
  };
  /* Saved secrets already reported as unreadable, so that each is logged once per process. */
  const unreadable = new Set<string>();
  /* Teams already reported as having more apps than a shortcut is tried against. */
  const crowded = new Set<string>();
  /** A secret that cannot be decrypted signs nothing, and must not stop the other apps' checks. */
  const readSecret = async (app: { appId: string; encryptedSigningSecret: string }) => {
    try {
      /* An empty secret is no secret: anybody could sign with it. */
      return (await decryptCredential(app.encryptedSigningSecret)) || undefined;
    } catch (error) {
      if (!unreadable.has(app.encryptedSigningSecret)) {
        unreadable.add(app.encryptedSigningSecret);
        deps.logError({
          ...getSafeErrorMetadata(error),
          appId: app.appId,
          reason: 'signing_secret_unreadable',
        });
      }
      return undefined;
    }
  };
  const protect =
    (action: (req: Request, res: Response) => Promise<void>): RequestHandler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (!acceptsChannelServiceToken(req.get('authorization'), deps.serviceToken())) {
        res.status(401).json({ error: 'invalid_service_auth' });
        return;
      }
      try {
        await action(req, res);
      } catch (error) {
        deps.logError(getSafeErrorMetadata(error));
        res.status(503).json({ error: 'slack_dispatch_unavailable' });
      }
    };
  const enabled = (settings: Settings) =>
    settings.channels.enabled &&
    settings.channels.transport === 'webhook' &&
    settings.channels.slackApp?.enabled;
  const global = (action: (req: Request, res: Response, settings: Settings) => Promise<void>) =>
    protect(async (req, res) => {
      const settings = await deps.readSettings();
      if (!enabled(settings)) {
        res.sendStatus(404);
        return;
      }
      await action(req, res, settings);
    });
  const organization = (
    action: (req: Request, res: Response, settings: AppSettings) => Promise<void>,
  ) =>
    protect(async (req, res) => {
      const input = scopeInput.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      if (!holdsApps(input.data.tenantId)) {
        res.sendStatus(404);
        return;
      }
      await tenantStorage.run(
        { tenantId: input.data.tenantId === '_' ? undefined : input.data.tenantId },
        async () => {
          const settings = await deps.readSettings(input.data.appId);
          if (!enabled(settings) || !settings.app) {
            res.sendStatus(404);
            return;
          }
          await action(req, res, { ...settings, app: settings.app });
        },
      );
    });
  return {
    bootstrap: global(async (req, res, { channels }) => {
      const slack = channels.slackApp;
      if (!slack) {
        res.sendStatus(404);
        return;
      }
      await prepare();
      deps.pulse?.beat({ tenantAddresses: req.query?.tenantAddresses === '1' });
      const workers = slack.gateway;
      res.json({
        messageAdapter: slack.messageAdapter,
        gateway: channelGatewayWirePolicySchema.parse({
          ...channels,
          version: CHANNEL_GATEWAY_POLICY_VERSION,
        }),
        workers: {
          ...workers,
          discoveryBatchSize: Math.min(workers.discoveryBatchSize, channels.maxMetadataPageSize),
        },
      });
    }),
    app: organization(async (_req, res, { app }) => {
      res.json({
        tenantId: getTenantId() || '_',
        appId: app.appId,
        signingSecret: app.signingSecret,
      });
    }),
    /*
     * Names the saved app whose signing secret signed a request that reached an address without an
     * app ID, and records Slack's address check against that secret.
     */
    signer: protect(async (req, res) => {
      const input = signedInput.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      const { tenantId, appId, teamId, timestamp, signature } = input.data;
      if (!holdsApps(tenantId)) {
        res.json({ signed: false } satisfies SharedSlackSigner);
        return;
      }
      await tenantStorage.run({ tenantId: tenantId === '_' ? undefined : tenantId }, async () => {
        const settings = await deps.readSettings();
        if (!enabled(settings)) {
          res.sendStatus(404);
          return;
        }
        const now = new Date((deps.now ?? Date.now)());
        const age = Math.abs(now.getTime() / 1000 - Number(timestamp));
        if (age > settings.channels.signatureToleranceSeconds) {
          res.json({ signed: false } satisfies SharedSlackSigner);
          return;
        }
        const body = Buffer.from(input.data.body, 'base64');
        const matching = async () => {
          let saved = await deps.workspaces.signingSecrets(appId, teamId);
          if (teamId && saved.length > TEAM_APP_LIMIT) {
            saved = saved.slice(0, TEAM_APP_LIMIT);
            const team = `${tenantId}:${teamId}`;
            if (!crowded.has(team)) {
              crowded.add(team);
              logger.warn(
                `[SlackDispatch] Only the ${TEAM_APP_LIMIT} apps with the newest secrets are tried ` +
                  `for a shortcut that names no app, and team ${teamId} has more`,
              );
            }
          }
          const signers = await Promise.all(
            saved.map(async (app) => {
              const secret = await readSecret(app);
              if (secret === undefined) return undefined;
              return signsSlackRequest(secret, { timestamp, signature, body }) ? app : undefined;
            }),
          );
          return signers.filter((app) => app !== undefined);
        };
        let [signer, another] = await matching();
        /*
         * An app that is being created has no saved secret yet. Its address check is kept while
         * setup is open, for a gateway that can answer it without counting it as checked.
         */
        let held = false;
        if (
          !signer &&
          input.data.addressCheck &&
          !appId &&
          !teamId &&
          req.query?.heldChecks === '1' &&
          isPlainAddressCheck(body)
        ) {
          held = await deps.workspaces.holdAddressCheck({
            at: now,
            timestamp,
            signature,
            body: body.toString('base64'),
          });
          /* A secret saved while the check was being kept did not see it, so look once more. */
          if (held) [signer, another] = await matching();
        }
        if (!signer) {
          res.json(
            (held ? { signed: false, held } : { signed: false }) satisfies SharedSlackSigner,
          );
          return;
        }
        /* Judged now, whether it is recorded or refused: no later save may use it. */
        if (held) await deps.workspaces.claimAddressChecks([signature]);
        if (another) {
          res.json({ signed: true } satisfies SharedSlackSigner);
          return;
        }
        if (input.data.addressCheck)
          await deps.workspaces.markEventsVerified(
            signer.appId,
            signer.encryptedSigningSecret,
            now,
          );
        res.json({ signed: true, appId: signer.appId } satisfies SharedSlackSigner);
      });
    }),
    resolve: organization(async (req, res, { app }) => {
      const parsed = routeInput.safeParse(req.body);
      if (!parsed.success) {
        res.sendStatus(400);
        return;
      }
      const { appId, teamId, target } = parsed.data;
      if (appId !== app.appId) {
        res.sendStatus(404);
        return;
      }
      const workspace = await deps.workspaces.route(appId, teamId);
      if (!workspace || (workspace.tenantId || '_') !== parsed.data.tenantId) {
        res.sendStatus(404);
        return;
      }
      await tenantStorage.run({ tenantId: workspace.tenantId }, async () => {
        type Metadata = Awaited<ReturnType<typeof deps.channels.getAgentChannelMetadata>>;
        const isActiveWorkspaceChannel = (channel: Metadata) => {
          return (
            channel?.type === 'slack' &&
            channel.status === 'active' &&
            channel.workspaceId === workspace.workspaceId &&
            channel.credentialMode === 'per_user'
          );
        };
        // Threads come from the Events API; the other targets come from interactions.
        if (target.kind === 'thread')
          deps.markEvent?.(workspace.workspaceId, !workspace.lastEventAt);
        let channelId: string | null = null;
        let preferred: Metadata = null;
        let retiredThread = false;
        if (target.kind === 'thread') {
          const threadChannelId = await deps.dispatch.thread(
            workspace.workspaceId,
            target.actorId,
            target.externalThreadKey,
          );
          if (threadChannelId) {
            retiredThread = true;
            channelId = threadChannelId;
          } else {
            if (target.externalChannelId.startsWith('D') && deps.preferences && deps.authority) {
              const key = {
                tenantId: workspace.tenantId || '_',
                workspaceId: workspace.workspaceId,
                externalUserId: target.actorId,
              };
              const pref = await deps.preferences.read(key);
              const actor = pref
                ? await deps.authority.resolveWorkspaceActor({ ...key, teamId })
                : null;
              const channel = actor?.channels.find((item) => item.channelId === pref?.channelId);
              if (
                actor &&
                actor.userId === pref?.userId &&
                channel &&
                isActiveWorkspaceChannel(channel) &&
                // Keep the existing fallback for lost access, but never silently send a
                // deleted preference's message to a different agent.
                ((await deps.authority.canViewAgent(actor, channel.agentId)) ||
                  !(await deps.hasAgent(channel.agentId)))
              ) {
                preferred = channel;
              }
            }
            channelId =
              preferred?.channelId ??
              (await deps.routes.resolve(workspace.workspaceId, target.externalChannelId))
                ?.channelId ??
              null;
          }
        } else if (target.kind === 'run')
          channelId = await deps.dispatch.run(workspace.workspaceId, target.runId);
        else if (target.kind === 'link') channelId = await deps.dispatch.link(target.linkId);
        else
          channelId = await deps.dispatch.message(workspace.workspaceId, target.externalMessageKey);
        const channel =
          preferred ?? (channelId ? await deps.channels.getAgentChannelMetadata(channelId) : null);
        const active = isActiveWorkspaceChannel(channel);
        if (channel && active) {
          // A binding can outlive either record. Only a confirmed absence is terminal.
          const [exists, owners] = await Promise.all([
            deps.hasAgent(channel.agentId),
            deps.owners([channel.createdBy]),
          ]);
          if (exists && owners.has(channel.createdBy)) {
            res.json({
              kind: 'bound',
              workspaceId: workspace.workspaceId,
              tenantId: workspace.tenantId || '_',
              channelId: channel.channelId,
            } satisfies SharedSlackRoute);
            return;
          }
        }
        if (target.kind !== 'thread' && !active) {
          res.sendStatus(404);
          return;
        }
        const current = await deps.workspaces.read(workspace.workspaceId);
        if (current?.status !== 'active' || !current.encryptedBotToken) {
          res.sendStatus(404);
          return;
        }
        res.json({
          kind: retiredThread ? 'retired_thread' : 'unmapped',
          workspace,
          botToken: await decryptCredential(current.encryptedBotToken),
        } satisfies SharedSlackRoute);
      });
    }),
    discover: global(async (req, res, { channels }) => {
      const workers = channels.slackApp?.gateway;
      if (!workers) {
        res.sendStatus(404);
        return;
      }
      const input = z
        .object({
          limit: z
            .number()
            .int()
            .min(1)
            .max(Math.min(workers.discoveryBatchSize, channels.maxMetadataPageSize)),
        })
        .strict()
        .safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      res.json(await runAsSystem(() => deps.dispatch.discover(input.data.limit, Date.now())));
    }),
    lifecycle: organization(async (req, res, { app }) => {
      const input = lifecycleInput.safeParse(req.body);
      if (!input.success) {
        res.sendStatus(400);
        return;
      }
      if (input.data.appId !== app.appId) {
        res.sendStatus(404);
        return;
      }
      const workspace = await deps.workspaces.route(input.data.appId, input.data.teamId);
      if (!workspace || (workspace.tenantId || '_') !== input.data.tenantId) {
        res.sendStatus(204);
        return;
      }
      await tenantStorage.run({ tenantId: workspace.tenantId }, async () => {
        const current = await deps.workspaces.read(workspace.workspaceId);
        if (current?.status !== 'active' || !current.encryptedBotToken) return;
        const response = await deps.fetch('https://slack.com/api/auth.test', {
          method: 'POST',
          redirect: 'error',
          headers: {
            Authorization: `Bearer ${await decryptCredential(current.encryptedBotToken)}`,
          },
          signal: AbortSignal.timeout(app.requestTimeoutMs),
        });
        if (!response.ok) throw new Error('Slack credential verification unavailable');
        const status = credentialStatus.parse(await readSlackJSON(response, app.maxResponseBytes));
        if (status.ok) {
          if (status.team_id !== current.teamId || status.user_id !== current.botUserId)
            throw new Error('Slack credential identity changed');
          return;
        }
        if (!status.error || !invalidCredentials.has(status.error))
          throw new Error('Slack credential verification unavailable');
        await deps.workspaces.disconnect(current.workspaceId, current.revision);
      });
      res.sendStatus(204);
    }),
  };
}
