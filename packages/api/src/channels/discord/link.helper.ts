import { createHash, randomUUID } from 'node:crypto';
import { discordChannelConfigSchema } from 'librechat-data-provider';
import {
  createDiscordApplicationLookup,
  createDiscordApplicationStorage,
  createDiscordAdmissionLookup,
  createDiscordBindingStorage,
  createDiscordConsentStorage,
  createDiscordGuildStorage,
  createDiscordProofStorage,
  tenantStorage,
} from '@librechat/data-schemas';
import type { DiscordConsentDestination } from '@librechat/data-schemas';
import type { DiscordChannelConfig } from 'librechat-data-provider';
import type { DiscordKeyring } from './keys';
import { createDiscordBrowserConsent, createDiscordConsentScope } from './browser';
import { encryptCredential } from '~/crypto/credentials';
import { createDiscordProviderFactory } from './runtime';
import { createDiscordComponents } from './component';
import { createDiscordDeploymentKeys } from './keys';
import { createDiscordLinkProof } from './proof';
import { manifestVersion } from './manifest';

export const ids = {
  applicationId: '123456789012345678',
  guildId: '123456789012345680',
  channelId: '123456789012345681',
  actorId: '123456789012345682',
  otherId: '123456789012345683',
};
export const clientSecret = 'private-client-secret';
export const accessToken = 'private-identity-access-token';
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');

/**
 * One tenant with a registered application, an installed guild and a channel bound to an agent,
 * so `/link` tickets can be issued, accepted and proven against real storage. Only Discord HTTP
 * is faked: `/oauth2/@me` answers with `state.discordUser`.
 */
type Consent = ReturnType<typeof createDiscordConsentStorage>;
export interface LinkFixture {
  userId: string;
  /** Mutable knobs the fakes read on every call. */
  state: {
    enabled: boolean;
    canUse: boolean;
    discordUser: string;
    settings: Partial<DiscordChannelConfig>;
  };
  fetch: jest.Mock<Promise<Response>, [string, RequestInit]>;
  scoped: <T>(run: () => Promise<T>) => Promise<T>;
  destination: DiscordConsentDestination;
  consent: Consent;
  browser: ReturnType<typeof createDiscordBrowserConsent>;
  deps: Parameters<typeof createDiscordLinkProof>[0] & {
    consent: Consent;
    applications: ReturnType<typeof createDiscordApplicationStorage>;
    keys: DiscordKeyring;
    readSettings: () => Promise<DiscordChannelConfig>;
  };
  proof: ReturnType<typeof createDiscordLinkProof>;
  issue: (
    token: string,
    input?: { actorHandle?: string; replace?: boolean },
  ) => Promise<NonNullable<Awaited<ReturnType<Consent['issue']>>>>;
  row: () => Promise<{
    state: string;
    userId?: unknown;
    revision: string;
    ticketHash: string;
  } | null>;
}

export async function createLinkFixture(
  db: typeof import('mongoose'),
  tenantId: string,
): Promise<LinkFixture> {
  const userId = String(new db.Types.ObjectId());
  const revision = randomUUID();
  const registrationGeneration = randomUUID();
  const applications = createDiscordApplicationStorage(db);
  const guilds = createDiscordGuildStorage(db);
  const bindings = createDiscordBindingStorage(db);
  const consent = createDiscordConsentStorage(db);
  const proofs = createDiscordProofStorage(db);
  const state = {
    enabled: true,
    canUse: true,
    discordUser: ids.actorId,
    settings: {} as Partial<DiscordChannelConfig>,
  };
  let event = BigInt('1300000000000000000');
  const scoped = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId }, run);
  const { destination } = await scoped(async () => {
    await db.models.User.collection.insertOne({ _id: new db.Types.ObjectId(userId), tenantId });
    const configured = await applications.configure({
      actorId: userId,
      applicationId: ids.applicationId,
      operationId: revision,
      claimTtlMs: 60000,
      credentials: {
        botUserId: '22',
        publicKey: 'a'.repeat(64),
        encryptedBotToken: await encryptCredential('private-bot-token'),
        encryptedClientSecret: await encryptCredential(clientSecret),
      },
    });
    if (!configured.ok) throw new Error(configured.code);
    await applications.saveRegistration({
      applicationId: ids.applicationId,
      value: {
        generation: registrationGeneration,
        token: randomUUID(),
        revision,
        version: manifestVersion,
        status: { state: 'registered' },
        intents: {},
        owned: {
          link: { id: '431', definition: 'test' },
          status: { id: '432', definition: 'test' },
          ask: { id: '433', definition: 'test' },
        },
      },
    });
    const installed = await guilds.connect({
      actorId: userId,
      applicationId: ids.applicationId,
      applicationRevision: revision,
      guildId: ids.guildId,
      name: 'Private Guild',
      operationId: randomUUID(),
      claimTtlMs: 60000,
    });
    if (!installed.ok) throw new Error(installed.code);
    const guild = await guilds.read(ids.applicationId, ids.guildId);
    if (!guild) throw new Error('test installation missing');
    const bound = await bindings.assign({
      applicationId: ids.applicationId,
      guildId: ids.guildId,
      installationId: guild.installationId,
      externalChannelId: ids.channelId,
      agentId: 'private-agent',
      actorId: userId,
      channelName: 'support',
      operationId: randomUUID(),
      installationRevision: guild.revision,
      applicationRevision: revision,
    });
    if (!bound.ok) throw new Error(bound.code);
    return {
      destination: {
        applicationId: ids.applicationId,
        guildId: ids.guildId,
        channelId: ids.channelId,
        actorId: ids.actorId,
        applicationOwner: userId,
        installationOwner: userId,
        installationId: guild.installationId,
        bindingRevision: bound.revision,
        registrationGeneration,
      },
    };
  });
  const readSettings = async () =>
    discordChannelConfigSchema.parse({ enabled: state.enabled, ...state.settings });
  const fetch = jest.fn<Promise<Response>, [string, RequestInit]>(async (url) => {
    const path = new URL(url).pathname.replace('/api/v10', '');
    if (path === '/oauth2/token')
      return Response.json({ access_token: accessToken, token_type: 'Bearer', scope: 'identify' });
    if (path === '/oauth2/@me')
      return Response.json({
        application: { id: ids.applicationId },
        scopes: ['identify'],
        user: { id: state.discordUser },
      });
    throw new Error('unexpected Discord request');
  });
  const scope = createDiscordConsentScope({
    security: createDiscordApplicationLookup(db),
    admission: createDiscordAdmissionLookup(db),
    bindings,
    guilds,
    canUse: async () => state.canUse,
  });
  const keys = createDiscordDeploymentKeys(process.env);
  const browser = createDiscordBrowserConsent({
    consent,
    scope,
    readSettings,
    pin: createDiscordComponents(keys).pin,
  });
  const deps = {
    consent,
    proofs,
    applications,
    scope,
    readSettings,
    keys,
    provider: createDiscordProviderFactory({ fetch, publicBaseUrl: 'https://api.example/base' }),
    linkLifetimeMs: async () => 600000,
  };
  return {
    userId,
    state,
    fetch,
    scoped,
    destination,
    consent,
    browser,
    deps,
    proof: createDiscordLinkProof(deps),
    /** Runs `/link` for the configured actor; each call is a newer Discord event. */
    issue: (token: string, input: { actorHandle?: string; replace?: boolean } = {}) =>
      scoped(async () => {
        event += BigInt(1 << 22);
        const row = await consent.issue(
          destination,
          { eventId: String(event), leaseUntil: new Date(Date.now() + 60000) },
          {
            linkId: randomUUID(),
            ticketHash: digest(token),
            expiresAt: new Date(Date.now() + 60000),
            ...input,
          },
        );
        if (!row) throw new Error('expected a pending ticket');
        return row;
      }),
    /** The stored consent row, including fields no API returns. */
    row: () =>
      scoped(() =>
        db.models.DiscordConsent.findOne({ channelId: ids.channelId }).lean<{
          state: string;
          userId?: unknown;
          revision: string;
          ticketHash: string;
        }>(),
      ),
  };
}
