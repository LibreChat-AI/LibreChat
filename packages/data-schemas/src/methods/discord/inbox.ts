import { z } from 'zod';
import { createHmac, randomInt } from 'node:crypto';
import { channelSnowflakeSchema, discordChannelConfigSchema } from 'librechat-data-provider';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { DiscordBucketStore } from './buckets';
import { SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import { createDiscordInboxModel } from '~/models/discord/inbox';
import { createChannelIndexGate } from '../channelIndexes';
import { createDiscordReservations } from './reservation';
import { createDiscordBuckets } from './buckets';
import { digest } from '../channelProtocol';
import { readServerTime } from './clock';
import { tenant } from './authority';

export interface DiscordInboxSubmission {
  applicationId: string;
  eventId: string;
  guildId: string;
  channelId: string;
  actorId: string;
  bodyHash: string;
  confirmation?: boolean;
  awaitFlush?: boolean;
  publicReply?: boolean;
  encryptedPayload?: string;
  direct?: true;
  directAuthority?: string;
  expiresAt: Date;
}

/** A sealed `v4:` envelope, or the `v3:` format of occurrences admitted before it. */
export const discordInboxCiphertext: z.ZodType<string> = z
  .string()
  .max(65536)
  .regex(/^(?:v3:[a-f0-9]{32}:(?:[a-f0-9]{2})+|v4:[\w-]{11}:[\w-]{16}:[\w-]{22}:[\w-]+)$/);
const admission: z.ZodType<DiscordInboxSubmission> = z
  .strictObject({
    applicationId: channelSnowflakeSchema,
    eventId: channelSnowflakeSchema,
    guildId: channelSnowflakeSchema,
    channelId: channelSnowflakeSchema,
    actorId: channelSnowflakeSchema,
    /** Digest of the authenticated Discord request body, independent of encryption randomness. */
    confirmation: z.boolean().optional(),
    awaitFlush: z.boolean().optional(),
    publicReply: z.boolean().optional(),
    bodyHash: z.string().regex(/^[a-f0-9]{64}$/),
    encryptedPayload: discordInboxCiphertext.optional(),
    direct: z.literal(true).optional(),
    directAuthority: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    expiresAt: z.date(),
  })
  .refine((value) =>
    value.direct ? value.encryptedPayload === undefined : value.encryptedPayload !== undefined,
  );

type Settlement = { state: 'direct'; reply: string } | { state: 'queued' } | null;

type Outcome =
  | { ok: true; duplicate: boolean; publicReply?: true; direct?: string; reply?: string }
  | {
      ok: false;
      code: 'capacity' | 'rate_limited' | 'event_conflict' | 'expired' | 'busy';
    };

export const discordInboxRelease = {
  encryptedPayload: '',
  encryptedReply: '',
  leaseId: '',
  leaseUntil: '',
  availableAt: '',
  replyReadyAt: '',
  ackReadyAt: '',
  ackDeadline: '',
  actorKey: '',
  channelKey: '',
  applicationSlot: '',
  actorSlot: '',
  channelSlot: '',
} as const;

function free(used: number[], limit: number): number | undefined {
  if (used.length >= limit) return;
  const slots = new Set(used);
  // Ranks are restricted to the remaining capacity even if an operator lowered the limit.
  let rank = randomInt(limit - used.length);
  for (let slot = 0; slot < limit; slot++) {
    if (slots.has(slot)) continue;
    if (rank === 0) return slot;
    rank--;
  }
}

/** Enqueue and quota reservation share a single document and its unique indexes. */
export function createDiscordInboxStorage(
  db: typeof import('mongoose'),
  /** The current routing key, then keys a rotation retired: duplicates match under any of them. */
  routing: Buffer | readonly Buffer[],
  readPolicy: () => Promise<Partial<DiscordChannelConfig['inbox']>> = async () => ({}),
  rateStore?: DiscordBucketStore<'redis'>,
) {
  const keys = Array.isArray(routing) ? routing : [routing];
  if (!keys.length || keys.some((key) => key.length < 32))
    throw new TypeError('Discord inbox routing key must be at least 32 bytes');
  const sign = (key: Buffer, value: object) =>
    createHmac('sha256', key).update(digest(value)).digest('hex');
  const routes = keys.map((key) => sign(key, { purpose: 'discord-lane' }));
  const model = createDiscordInboxModel(db);
  const ready = createChannelIndexGate(() => [model]);
  const buckets = createDiscordBuckets(db);
  const reservations = createDiscordReservations(db, model, buckets, rateStore);
  async function settled(key: {
    tenantId: string | null;
    applicationId: string;
    eventId: string;
    fingerprint: string;
  }): Promise<Settlement> {
    const row = await model
      .findOne(key)
      .select('direct state reservation +encryptedReply +directAuthority')
      .read('primary')
      .lean();
    if (row?.direct && row.state === 'completed' && row.encryptedReply)
      return { state: 'direct', reply: row.encryptedReply };
    return row && !row.direct ? { state: 'queued' } : null;
  }
  async function liveDirect() {
    const now = await readServerTime(db);
    return {
      expiresAt: { $gt: now },
      $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $gt: now } }],
    };
  }
  return {
    async deferDirect(
      applicationId: string,
      eventId: string,
      fingerprint: string,
      payload: string,
      remainingMs: () => number,
      authority?: string,
    ): Promise<Settlement> {
      const [policy, arrived] = await Promise.all([
        readPolicy(),
        readServerTime(db).then((now) => +now - Math.max(0, 3000 - remainingMs())),
      ]);
      const limits = discordChannelConfigSchema.shape.inbox.parse(policy);
      const key = { tenantId: tenant() ?? null, applicationId, eventId, fingerprint };
      const row = await model.updateOne(
        // A redelivery supplies a fresh sealed payload even if the original execution lease ended.
        // Recovery and deferral race on the same state and only one can release or queue its permit.
        {
          ...key,
          directAuthority: authority ?? { $exists: false },
          direct: true,
          state: 'direct',
          expiresAt: { $gt: await readServerTime(db) },
        },
        {
          $set: {
            state: 'queued',
            encryptedPayload: discordInboxCiphertext.parse(payload),
            replyReadyAt: new Date(arrived + limits.receiptFallbackMs),
            ackDeadline: new Date(arrived + 3000),
          },
          $unset: { direct: '', leaseUntil: '' },
        },
      );
      return row.modifiedCount === 1 ? { state: 'queued' } : settled(key);
    },
    async finishDirect(
      applicationId: string,
      eventId: string,
      fingerprint: string,
      reply: string,
      authority?: string,
    ): Promise<Settlement> {
      const key = { tenantId: tenant() ?? null, applicationId, eventId, fingerprint };
      const { encryptedReply: _reply, ...release } = discordInboxRelease;
      const row = await model
        .findOneAndUpdate(
          {
            ...key,
            directAuthority: authority ?? { $exists: false },
            state: 'direct',
            ...(await liveDirect()),
            direct: true,
          },
          {
            $set: { state: 'completed', encryptedReply: discordInboxCiphertext.parse(reply) },
            $unset: release,
          },
          {
            returnDocument: 'after',
            projection: { tenantId: 1, applicationId: 1, eventId: 1, state: 1, reservation: 1 },
          },
        )
        .lean();
      if (row?.reservation) await reservations.release(row);
      return row ? { state: 'direct', reply } : settled(key);
    },
    async submit(input: DiscordInboxSubmission, now: Date, deliverSaved = false): Promise<Outcome> {
      const parsed = admission.parse(input);
      const time = z.date().parse(now).getTime();
      if (parsed.expiresAt.getTime() <= time || parsed.expiresAt.getTime() > time + 900_000)
        return { ok: false, code: 'expired' };
      const partition = tenant();
      const scope = { tenantId: partition ?? null, applicationId: parsed.applicationId };
      const key = { ...scope, eventId: parsed.eventId };
      const identity = {
        ...key,
        actorId: parsed.actorId,
        guildId: parsed.guildId,
        channelId: parsed.channelId,
        bodyHash: parsed.bodyHash,
      };
      const fingerprints = keys.map((key) => sign(key, identity));
      const known = new Set(fingerprints);
      const limits = discordChannelConfigSchema.shape.inbox.parse(await readPolicy());
      await ready();
      const readOwn = () =>
        model
          .findOne(key)
          .select(
            '+fingerprint expiresAt publicReply direct state reservation +encryptedReply +directAuthority',
          )
          .readConcern('majority')
          .read('primary')
          .lean();
      const [initialRow, { databaseNow, arrived }] = await Promise.all([
        readOwn(),
        readServerTime(db).then((databaseNow) => ({
          databaseNow,
          arrived: +databaseNow + (time - Date.now()),
        })),
      ]);
      const evaluate = (
        row: {
          fingerprint?: string;
          expiresAt: Date;
          publicReply?: boolean;
          state?: string;
          direct?: boolean;
          directAuthority?: string;
          encryptedReply?: string;
        } | null,
      ): Outcome | null => {
        if (!row) return null;
        if (!row.fingerprint || !known.has(row.fingerprint))
          return { ok: false, code: 'event_conflict' };
        if (row.direct && row.state === 'direct' && row.directAuthority !== parsed.directAuthority)
          return { ok: false, code: 'event_conflict' };
        if (row.state === 'admitting' || row.state === 'refused') return null;
        if (row.expiresAt <= databaseNow || (row.direct && row.state === 'expired'))
          return { ok: false, code: 'expired' };
        return {
          ok: true,
          duplicate: true,
          ...(row.direct && { direct: row.fingerprint }),
          ...(row.direct && row.state === 'completed' && { reply: row.encryptedReply }),
          ...(row.publicReply ? { publicReply: true as const } : {}),
        };
      };
      const previous = async (): Promise<Outcome | null> => evaluate(await readOwn());
      const resolveEventCollision = async (needsDelivery = false): Promise<Outcome> => {
        const settled = (value: Outcome) => !(needsDelivery && value.ok && value.direct);
        // On a lagging multi-member replica set, a duplicate-key error can arrive before the
        // winning insert is majority-committed. Retry bounded majority reads before returning
        // `busy`, reserving `event_conflict` for a confirmed fingerprint or tenant mismatch.
        for (let retry = 0; retry < 5; retry++) {
          const winner = await previous();
          if (winner && settled(winner)) return winner;
          const owner = await tenantStorage.run({ tenantId: SYSTEM_TENANT_ID }, () =>
            model
              .findOne({ applicationId: parsed.applicationId, eventId: parsed.eventId })
              .select('tenantId')
              .readConcern('majority')
              .read('primary')
              .lean()
              .exec(),
          );
          if (owner) {
            if ((owner.tenantId ?? null) !== (partition ?? null))
              return { ok: false, code: 'event_conflict' };
            const visible = await previous();
            if (visible && settled(visible)) return visible;
          }
          if (retry < 4) await new Promise((resolve) => setTimeout(resolve, 10 * (retry + 1)));
        }
        return { ok: false, code: 'busy' };
      };
      const stored = evaluate(initialRow);
      const replay =
        deliverSaved && !parsed.direct && stored?.ok && stored.reply ? stored.direct : undefined;
      if (stored && !replay) return stored;
      if (
        initialRow?.state === 'refused' ||
        initialRow?.state === 'admitting' ||
        (replay && initialRow?.reservation)
      )
        await reservations.recover(key, databaseNow, limits.recoveryScanLimit);
      const holdMode = (at: Date) => {
        const until = limits.admissionsPerMinute
          ? new Date(Math.max(+parsed.expiresAt, (Math.floor(+at / 60_000) + 1) * 60_000))
          : parsed.expiresAt;
        return buckets.enter(
          parsed.applicationId,
          limits.admissionsPerMinute ? (rateStore ?? buckets).backend : 'slots',
          until,
          routes,
          async () =>
            !(await model
              .exists({
                ...scope,
                state: { $in: ['admitting', 'direct', 'queued', 'processing', 'reply'] },
                expiresAt: { $gt: await readServerTime(db) },
              })
              .read('primary')),
        );
      };
      const lane = (key: Buffer) => ({
        actor: sign(key, { ...scope, actor: parsed.actorId }),
        channel: sign(key, { ...scope, channel: parsed.channelId, guild: parsed.guildId }),
      });
      const slots = (identity: ReturnType<typeof lane>, clean: boolean) =>
        Promise.all([
          model
            .distinct('applicationSlot', { ...scope, applicationSlot: { $exists: true } })
            .read('primary'),
          model
            .distinct('actorSlot', {
              ...scope,
              actorKey: identity.actor,
              actorSlot: { $exists: true },
            })
            .read('primary'),
          model
            .distinct('channelSlot', {
              ...scope,
              channelKey: identity.channel,
              channelSlot: { $exists: true },
            })
            .read('primary'),
          ...(clean
            ? [
                model.updateMany(
                  {
                    ...scope,
                    state: { $in: ['direct', 'queued', 'processing', 'reply'] },
                    $or: [
                      { expiresAt: { $lte: databaseNow } },
                      { state: 'direct', leaseUntil: { $lte: databaseNow } },
                    ],
                    applicationSlot: { $exists: true },
                  },
                  { $set: { state: 'expired' }, $unset: discordInboxRelease },
                ),
              ]
            : []),
        ]);
      const primary = lane(keys[0]);
      const [route, firstSlots] = await Promise.all([
        holdMode(databaseNow),
        !limits.admissionsPerMinute ? slots(primary, true) : undefined,
      ]);
      if (!route)
        return {
          ok: false,
          code: parsed.expiresAt <= (await readServerTime(db)) ? 'expired' : 'busy',
        };
      const generation = routes.indexOf(route);
      const laneKey = keys[generation];
      const fingerprint = fingerprints[generation];
      const identityKeys = generation === 0 ? primary : lane(laneKey);
      const { actor: actorKey, channel: channelKey } = identityKeys;
      const row = {
        tenantId: partition ?? undefined,
        applicationId: parsed.applicationId,
        eventId: parsed.eventId,
        fingerprint,
        actorKey,
        channelKey,
        ...(replay && { replay }),
        ...(parsed.direct
          ? {
              direct: true as const,
              directAuthority: parsed.directAuthority,
              leaseUntil: new Date(Math.min(+parsed.expiresAt, +databaseNow + limits.leaseMs)),
            }
          : { encryptedPayload: parsed.encryptedPayload }),
        ...(parsed.awaitFlush
          ? {
              replyReadyAt: new Date(arrived + limits.receiptFallbackMs),
              ackDeadline: new Date(arrived + 3000),
            }
          : {}),
        ...(parsed.publicReply ? { publicReply: true } : {}),
        ...(parsed.confirmation
          ? { ackReadyAt: new Date(arrived + limits.receiptFallbackMs) }
          : {}),
        expiresAt: parsed.expiresAt,
        purgeAt: new Date(time + limits.retentionMs),
      };
      if (limits.admissionsPerMinute) {
        if (parsed.expiresAt <= databaseNow) return { ok: false, code: 'expired' };
        try {
          const identities = keys.map((key) => (key === laneKey ? identityKeys : lane(key)));
          const rateLimits = limits.admissionsPerMinute;
          const reserve = (at: Date) => reservations.admit(row, limits, rateLimits, at, identities);
          let outcome = await reserve(databaseNow);
          if (outcome === 'busy' && replay) return resolveEventCollision(true);
          if (outcome === 'busy') {
            const retry = await readServerTime(db);
            if (retry >= parsed.expiresAt) return { ok: false, code: 'expired' };
            if (Math.floor(+retry / 60_000) === Math.floor(+databaseNow / 60_000))
              return { ok: false, code: 'busy' };
            if ((await holdMode(retry)) !== route) return { ok: false, code: 'busy' };
            outcome = await reserve(retry);
          }
          if (outcome === 'busy' && (await readServerTime(db)) >= parsed.expiresAt)
            return { ok: false, code: 'expired' };
          if (outcome !== 'accepted') return { ok: false, code: outcome };
          return {
            ok: true,
            duplicate: false,
            ...(parsed.direct && { direct: fingerprint }),
            ...(parsed.publicReply && { publicReply: true as const }),
          };
        } catch (error) {
          if (
            error instanceof db.mongo.MongoServerError &&
            error.code === 11000 &&
            'eventId' in (error.keyPattern ?? {})
          ) {
            return resolveEventCollision();
          }
          throw error;
        }
      }
      // Retry an index collision a bounded number of times before asking the ingress to retry.
      for (let attempt = 0; attempt < 8; attempt++) {
        const [applications, actors, channels] =
          attempt === 0 && generation === 0 && firstSlots
            ? firstSlots
            : await slots(identityKeys, attempt === 0);
        if (parsed.expiresAt <= (await readServerTime(db))) return { ok: false, code: 'expired' };
        const applicationSlot = free(applications, limits.maxPendingPerApplication);
        const actorSlot = free(actors, limits.maxPendingPerActor);
        const channelSlot = free(channels, limits.maxPendingPerChannel);
        if (applicationSlot == null || actorSlot == null || channelSlot == null) {
          // Attempt 0 reads slots concurrently with expiry cleanup; re-read once after cleanup finishes.
          if (attempt === 0) continue;
          const winner = await previous();
          if (replay)
            return winner?.ok && !winner.direct ? winner : { ok: false, code: 'capacity' };
          if (winner) return winner;
          const pending = await tenantStorage.run({ tenantId: SYSTEM_TENANT_ID }, () =>
            model
              .exists({ applicationId: parsed.applicationId, eventId: parsed.eventId })
              .read('primary'),
          );
          return pending ? resolveEventCollision() : { ok: false, code: 'capacity' };
        }
        try {
          if (replay) {
            const queued = await model.updateOne(
              {
                ...key,
                direct: true,
                state: 'completed',
                fingerprint: replay,
                expiresAt: { $gt: await readServerTime(db) },
              },
              {
                $set: {
                  applicationSlot,
                  actorSlot,
                  channelSlot,
                  actorKey,
                  channelKey,
                  encryptedPayload: parsed.encryptedPayload,
                  ackDeadline: row.ackDeadline,
                  replyReadyAt: row.replyReadyAt,
                  state: 'reply',
                },
                $unset: { direct: '', leaseUntil: '' },
              },
            );
            if (!queued.matchedCount) return resolveEventCollision(true);
          } else {
            await model.create({
              ...row,
              applicationSlot,
              actorSlot,
              channelSlot,
              state: parsed.direct ? 'direct' : 'queued',
            });
          }
          if (parsed.expiresAt <= (await readServerTime(db))) {
            await model.updateOne(
              {
                ...key,
                fingerprint: replay ?? fingerprint,
                state: parsed.direct ? 'direct' : 'queued',
                ...(replay && { state: 'reply' }),
              },
              { $set: { state: 'expired' }, $unset: discordInboxRelease },
            );
            return { ok: false, code: 'expired' };
          }
          return {
            ok: true,
            duplicate: false,
            ...(parsed.direct && { direct: fingerprint }),
            ...(parsed.publicReply ? { publicReply: true as const } : {}),
          };
        } catch (error) {
          if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
          if ('eventId' in (error.keyPattern ?? {})) return resolveEventCollision();
          const winner = await previous();
          if (winner && !(replay && winner.ok && winner.direct)) return winner;
        }
      }
      return { ok: false, code: 'busy' };
    },
  };
}

/** The public gateway finished writing the deferred response. Discord receipt is verified separately. */
export function createDiscordAckMarker(db: typeof import('mongoose')) {
  const model = createDiscordInboxModel(db);
  return async (applicationId: string, eventId: string): Promise<void> => {
    await model.updateOne(
      {
        tenantId: tenant() ?? null,
        applicationId: channelSnowflakeSchema.parse(applicationId),
        eventId: channelSnowflakeSchema.parse(eventId),
        state: { $in: ['direct', 'queued', 'processing', 'reply'] },
        $or: [{ ackReadyAt: { $exists: true } }, { replyReadyAt: { $exists: true } }],
      },
      { $unset: { ackReadyAt: '', replyReadyAt: '' } },
    );
  };
}
