import { z } from 'zod';
import { getTenantId } from '@librechat/data-schemas';
import { channelActorMatchesChannel, slackRunActorSchema } from 'librechat-data-provider';
import type { ChannelExternalIdentity } from 'librechat-data-provider';
import type { AgentChannelRecord } from '@librechat/data-schemas';
import type { Request, Response, RequestHandler } from 'express';
import type { createChannelIdentityService, ChannelLinkPrincipal } from './identity';
import type { SlackProfileReader } from './slackProfile';
import type { SafeErrorMetadata } from '~/utils/errors';
import type { ChannelServiceGuard } from './types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { isSameEmail } from '~/auth/email';

export interface ChannelIdentityHttpDependencies {
  personal?: ReturnType<typeof import('./discord/personal').createDiscordPersonalLinks>;
  discord?: {
    preview: ReturnType<typeof import('./discord/browser').createDiscordBrowserConsent>['preview'];
    accept: ReturnType<typeof import('./discord/linkHttp').createDiscordLinkHandlers>['accept'];
  };
  identity: ReturnType<typeof createChannelIdentityService>;
  guard: ChannelServiceGuard;
  /** Says more about the Slack account on the page that links it. */
  readSlackProfile?: SlackProfileReader;
  /** Told once a link is removed, so the sign-in stored for its runs goes too. */
  onUnlink?: (userId: string) => Promise<void>;
  /** Receives sanitized metadata for a failure the route answers with 503. */
  logError?: (metadata: SafeErrorMetadata) => void;
}

export interface ChannelIdentityHandlers {
  preview: RequestHandler;
  accept: RequestHandler;
  list: RequestHandler;
  revoke: RequestHandler;
  inspectActor: RequestHandler;
  issue: RequestHandler;
  confirm: RequestHandler;
  reply: RequestHandler;
}

const token = z.string().regex(/^(?:discord\.)?[A-Za-z0-9_-]{43}$/);
const revision = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\w-]+$/);
const slackId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^:\s/\\]+$/);
const previewBody = z.object({ ticket: token }).strict();
const acceptBody = previewBody
  .extend({ revision })
  .strict()
  .refine(
    ({ ticket, revision }) =>
      !ticket.startsWith('discord.') || z.uuid().safeParse(revision).success,
  );
const confirmBody = z
  .object({
    linkId: revision,
    revision,
    actorHandle: z.string().max(160).optional(),
  })
  .strict();
const revisionBody = z.object({ revision }).strict();
const accountEmail = z.object({ email: z.string().min(1) });
const pendingPromptBody = z
  .object({
    eventId: z.string().min(1).max(256),
    externalChannelId: slackId,
    externalThreadKey: z.string().min(1).max(512),
    externalMessageKey: z.string().min(1).max(512),
    actor: slackRunActorSchema,
    input: z.string().min(1).max(100_000),
    attachments: z.literal(true).optional(),
  })
  .strict();
const issueBody = z
  .object({
    actorHandle: z.string().max(160).optional(),
    originExternalChannelId: z
      .string()
      .regex(/^[CDG][A-Z0-9]{1,63}$/)
      .optional(),
    pendingPrompt: pendingPromptBody.optional(),
  })
  .strict();

type BrowserHandler = (
  req: Request,
  res: Response,
  principal: ChannelLinkPrincipal,
  name: string,
) => Promise<void>;
const legacy = (code: string) => ({ ok: false, error: { code } });

/**
 * Resolves the signed-in principal in the request tenant and maps an unexpected failure to 503,
 * reported to `logError` as sanitized metadata. Mount behind JWT, plus same-origin for writes.
 * `failure` shapes the error body.
 */
export const browserRoute =
  (
    handler: BrowserHandler,
    failure: (code: string) => object = legacy,
    logError?: (metadata: SafeErrorMetadata) => void,
  ): RequestHandler =>
  async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const parsedUser = z
      .object({
        id: z.string().min(1),
        tenantId: z.string().nullish(),
        name: z.string().nullish(),
      })
      .safeParse(req.user);
    if (!parsedUser.success) {
      res.status(401).json(failure('forbidden'));
      return;
    }
    const user = parsedUser.data;
    const tenantId = getTenantId() || '_';
    if ((user.tenantId || '_') !== tenantId) {
      res.status(403).json(failure('forbidden'));
      return;
    }
    // Slack confirmation shows a display label, never the browser account's email.
    const name = typeof user.name === 'string' ? user.name.trim() : '';
    const safeName =
      name &&
      !name.includes('@') &&
      [...name].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
    const accountLabel = safeName ? name.slice(0, 200) : 'Linked account';
    try {
      await handler(req, res, { userId: user.id, tenantId, accountLabel }, name);
    } catch (error) {
      logError?.(getSafeErrorMetadata(error));
      res.status(503).json(failure('unavailable'));
    }
  };

/** Browser handlers must additionally be mounted behind JWT and same-origin middleware. */
export function createChannelIdentityHandlers(
  deps: ChannelIdentityHttpDependencies,
): ChannelIdentityHandlers {
  const route = (handler: BrowserHandler) => browserRoute(handler, legacy, deps.logError);
  const actor = (
    handler: (
      req: Request,
      res: Response,
      identity: ChannelExternalIdentity,
      channel: AgentChannelRecord,
    ) => Promise<void>,
  ): RequestHandler =>
    deps.guard(async (req, res, channel) => {
      res.set('Cache-Control', 'no-store');
      const externalUserId = z
        .string()
        .regex(/^[UW][A-Z0-9]{1,127}$/)
        .safeParse(req.params.externalUserId);
      if (
        !externalUserId.success ||
        channel.revision == null ||
        !channel.slack?.teamId ||
        !channel.slack.appId
      ) {
        res.status(400).json({ ok: false, error: { code: 'forbidden' } });
        return;
      }
      await handler(
        req,
        res,
        {
          tenantId: channel.tenantId || '_',
          channelId: channel.channelId,
          channelRevision: channel.revision,
          agentId: channel.agentId,
          teamId: channel.slack.teamId,
          appId: channel.slack.appId,
          externalUserId: externalUserId.data,
        },
        channel,
      );
    });
  return {
    preview: route(async (req, res, principal, name) => {
      const parsed = previewBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: { code: 'invalid_ticket' } });
        return;
      }
      if (parsed.data.ticket.startsWith('discord.')) {
        const result = await deps.discord?.preview(
          { userId: principal.userId, name },
          parsed.data.ticket.slice(8),
        );
        res.json(result ?? { ok: false, error: { code: 'invalid_ticket' } });
        return;
      }
      const account = accountEmail.safeParse(req.user);
      res.json(
        await deps.identity.preview(principal, parsed.data.ticket, async (origin) => {
          const profile = await deps.readSlackProfile?.(
            { channelId: origin.channelId, revision: origin.channelRevision },
            origin.externalUserId,
          );
          return {
            ...(profile?.name && { actorName: profile.name }),
            ...(profile?.missing === 'missing_scope' && { requiresSlackReconnect: true }),
            /** Only whether they are the same: the address itself is nobody else's to see. */
            ...(profile?.email &&
              account.success && { emailMatches: isSameEmail(profile.email, account.data.email) }),
          };
        }),
      );
    }),
    accept: route(async (req, res, principal, name) => {
      const parsed = acceptBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: { code: 'invalid_ticket' } });
        return;
      }
      if (parsed.data.ticket.startsWith('discord.')) {
        const result = await deps.discord?.accept(
          req,
          res,
          { userId: principal.userId, name },
          parsed.data.ticket.slice(8),
          parsed.data.revision,
        );
        res.json(result ?? { ok: false, error: { code: 'invalid_ticket' } });
        return;
      }
      res.json(await deps.identity.accept(principal, parsed.data.ticket, parsed.data.revision));
    }),
    list: route(async (_req, res, principal) => {
      const [slack, discord] = await Promise.all([
        deps.identity.list(principal),
        deps.personal?.list(principal.userId),
      ]);
      res.json([...slack, ...(discord ?? [])]);
    }),
    revoke: route(async (req, res, principal) => {
      const parsed = revisionBody.safeParse(req.body);
      if (
        typeof req.params.linkId === 'string' &&
        req.params.linkId.startsWith('discord.') &&
        parsed.success
      ) {
        if (!deps.personal) {
          res.status(503).json({ ok: false, error: { code: 'unavailable' } });
          return;
        }
        const result = await deps.personal.revoke(
          principal.userId,
          req.params.linkId,
          parsed.data.revision,
        );
        if (result.ok) await deps.onUnlink?.(principal.userId);
        res.json(result);
        return;
      }
      const linkId = revision.safeParse(req.params.linkId);
      if (!parsed.success || !linkId.success) {
        res.status(400).json({ ok: false, error: { code: 'changed' } });
        return;
      }
      const result = await deps.identity.revoke(principal, linkId.data, parsed.data.revision);
      if (result.ok) await deps.onUnlink?.(principal.userId);
      res.json(result);
    }),
    inspectActor: actor(async (_req, res, identity) => {
      res.json(await deps.identity.inspectActor(identity));
    }),
    issue: actor(async (req, res, identity, channel) => {
      const parsed = issueBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: { code: 'forbidden' } });
        return;
      }
      const { actorHandle, originExternalChannelId, pendingPrompt } = parsed.data;
      if (pendingPrompt) {
        if (
          !channelActorMatchesChannel(channel, pendingPrompt.actor) ||
          pendingPrompt.actor.externalUserId !== identity.externalUserId
        ) {
          res.status(400).json({ ok: false, error: { code: 'forbidden' } });
          return;
        }
      }
      res.json(
        await deps.identity.issue(identity, {
          ...(actorHandle !== undefined ? { actorHandle } : {}),
          ...(originExternalChannelId !== undefined ? { originExternalChannelId } : {}),
          ...(pendingPrompt
            ? {
                pendingPrompt: {
                  ...pendingPrompt,
                  channelId: channel.channelId,
                  channelRevision: channel.revision,
                  agentId: channel.agentId,
                },
              }
            : {}),
        }),
      );
    }),
    reply: actor(async (req, res, identity) => {
      const parsed = z
        .object({
          linkId: revision,
          attempt: z.string().regex(/^[a-f0-9]{64}$/),
          responseUrl: z.string().max(2048),
          actorHandle: z.string().max(160).optional(),
        })
        .strict()
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: { code: 'forbidden' } });
        return;
      }
      const result = await deps.identity.registerReply(
        identity,
        parsed.data.linkId,
        parsed.data.attempt,
        parsed.data.responseUrl,
        parsed.data.actorHandle,
      );
      res.json(result);
      // Slack's acknowledgement deadline is shorter than the configured outbound timeout.
      if (result.ok)
        await deps.identity.notifyReply(identity, parsed.data.linkId, parsed.data.attempt);
    }),
    confirm: actor(async (req, res, identity) => {
      const parsed = confirmBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ ok: false, error: { code: 'changed' } });
        return;
      }
      const result = await deps.identity.confirm(
        identity,
        parsed.data.linkId,
        parsed.data.revision,
        parsed.data.actorHandle !== undefined
          ? { actorHandle: parsed.data.actorHandle }
          : undefined,
      );
      if (!result.ok) {
        res.json(result);
        return;
      }
      // A gateway only needs the confirmed state, never an internal principal or credential.
      const inspected = await deps.identity.inspectActor(identity);
      res.json(
        inspected.ok && inspected.value && result.value.replayed
          ? {
              ok: true,
              value: {
                ...inspected.value,
                replayed: true,
                ...(result.value.replayedAttachments ? { replayedAttachments: true } : {}),
              },
            }
          : inspected,
      );
    }),
  };
}
