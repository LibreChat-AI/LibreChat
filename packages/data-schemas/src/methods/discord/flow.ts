import type { DiscordInstallRecord, DiscordInstallView } from '~/models/discord/flow';
import { createDiscordInstallModel } from '~/models/discord/flow';
import { createDiscordApplicationStorage } from './application';
import { createChannelIndexGate } from '../channelIndexes';
import { createGuildModel } from '~/models/discord/guild';
import { active, tenant } from './authority';

export type DiscordInstallError =
  | 'invalid_state'
  | 'application_changed'
  | 'installation_changed'
  | 'principal_unavailable';
export type DiscordInstallResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: DiscordInstallError } };
export interface StartDiscordInstall {
  stateHash: string;
  sessionHash: string;
  userId: string;
  applicationId: string;
  applicationRevision: string;
  expiresAt: Date;
  installationId?: string;
  installationRevision?: string;
}
export interface ConsumeDiscordInstall {
  stateHash: string;
  sessionHash: string;
  userId: string;
  now: Date;
}
export interface DiscordInstallStorage {
  start(input: StartDiscordInstall): Promise<DiscordInstallResult<DiscordInstallView>>;
  consume(input: ConsumeDiscordInstall): Promise<DiscordInstallResult<DiscordInstallView>>;
  cancel(input: Pick<ConsumeDiscordInstall, 'stateHash' | 'sessionHash' | 'userId'>): Promise<void>;
}
const failure = (
  code: DiscordInstallError,
): { ok: false; error: { code: DiscordInstallError } } => ({ ok: false, error: { code } });
const hash = /^[a-f\d]{64}$/;

function view({
  stateHash,
  tenantId,
  userId,
  applicationId,
  applicationRevision,
  expiresAt,
  guildId,
  installationId,
  installationRevision,
}: DiscordInstallView): DiscordInstallView {
  return {
    stateHash,
    tenantId,
    userId,
    applicationId,
    applicationRevision,
    expiresAt,
    ...(guildId ? { guildId, installationId, installationRevision } : {}),
  };
}
export function createDiscordInstallStorage(db: typeof import('mongoose')): DiscordInstallStorage {
  const states = createDiscordInstallModel(db);
  const apps = createDiscordApplicationStorage(db);
  const guilds = createGuildModel(db);
  const ready = createChannelIndexGate(() => [states]);
  async function check(
    record: StartDiscordInstall | DiscordInstallView,
  ): Promise<DiscordInstallResult<string | undefined>> {
    const [app, actor] = await Promise.all([
      apps.read(record.applicationId),
      active(db, record.userId, tenant()),
    ]);
    if (!actor) return failure('principal_unavailable');
    if (!app || app.revision !== record.applicationRevision) return failure('application_changed');
    if (!record.installationId) return { ok: true, value: undefined };
    const guild = await guilds
      .findOne({
        _id: record.installationId,
        tenantId: tenant() ?? null,
        applicationId: record.applicationId,
        generation: app.generation,
        revision: record.installationRevision,
        state: { $ne: 'pending' },
      })
      .read('primary')
      .lean();
    if (!guild || !(await active(db, guild.createdBy, tenant())))
      return failure('installation_changed');
    return { ok: true, value: guild.guildId };
  }
  return {
    async start(input) {
      const partition = tenant();
      if (
        !hash.test(input.stateHash) ||
        !hash.test(input.sessionHash) ||
        !Number.isFinite(input.expiresAt.getTime()) ||
        input.expiresAt.getTime() <= Date.now() ||
        Boolean(input.installationId) !== Boolean(input.installationRevision)
      )
        return failure('invalid_state');
      await ready();
      const scope = await check(input);
      if (!scope.ok) return scope;
      const record: DiscordInstallRecord = { ...input, tenantId: partition, guildId: scope.value };
      await states.create(record);
      const live = await check(input);
      if (!live.ok) {
        await states.deleteOne({
          stateHash: input.stateHash,
          sessionHash: input.sessionHash,
          tenantId: partition ?? null,
        });
        return live;
      }
      return { ok: true, value: view(record) };
    },
    async consume(input) {
      if (!hash.test(input.stateHash) || !hash.test(input.sessionHash))
        return failure('invalid_state');
      const record = await states
        .findOneAndDelete({
          stateHash: input.stateHash,
          sessionHash: input.sessionHash,
          userId: input.userId,
          tenantId: tenant() ?? null,
          expiresAt: { $gt: input.now },
        })
        .select('+stateHash')
        .lean();
      if (!record) return failure('invalid_state');
      const live = await check(record);
      if (!live.ok) return live;
      if (record.guildId !== live.value) return failure('installation_changed');
      return { ok: true, value: view(record) };
    },
    async cancel(input) {
      if (!hash.test(input.stateHash) || !hash.test(input.sessionHash)) return;
      await states.deleteOne({ ...input, tenantId: tenant() ?? null });
    },
  };
}
