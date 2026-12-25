import { randomUUID } from 'node:crypto';
import type {
  DiscordCommandName,
  DiscordRegistration,
  DiscordRegistrationStatus,
} from 'librechat-data-provider';
import type { createDiscordApplicationStorage } from '@librechat/data-schemas';
import type { DiscordProviderClient, DiscordProviderResult } from './client';
import { commandNames, manifestVersion, planCommand, verifiedCommand } from './manifest';

interface Options {
  storage: ReturnType<typeof createDiscordApplicationStorage>;
  provider: DiscordProviderClient;
  applicationId: string;
  revision: string;
  botToken: string;
  write: boolean;
  ttl: number;
  allowed: () => Promise<boolean>;
}
type Result =
  | DiscordProviderResult<DiscordRegistrationStatus>
  | { ok: false; error: { code: 'changed' | 'forbidden' } };

export async function reconcileCommands(options: Options): Promise<Result> {
  const { storage, provider, applicationId, revision, botToken, write, ttl } = options;
  const previous = await storage.registration(applicationId, revision);
  let token = previous?.token;
  let state: DiscordRegistration = {
    token: token ?? '',
    generation:
      previous?.status.state === 'registered' && previous.revision !== revision
        ? randomUUID()
        : (previous?.generation ?? previous?.token ?? randomUUID()),
    revision,
    version: manifestVersion,
    owned: previous?.owned ?? {},
    intents: previous?.revision === revision ? previous.intents : {},
    status: previous?.revision === revision ? previous.status : { state: 'pending' },
  };
  const changed = { ok: false, error: { code: 'changed' } } as const;
  const forbidden = { ok: false, error: { code: 'forbidden' } } as const;
  async function save(
    status: DiscordRegistrationStatus,
    intent?: { name: DiscordCommandName; oldId: string },
  ): Promise<boolean> {
    const generation =
      state.status.state === 'registered' && status.state !== 'registered'
        ? randomUUID()
        : state.generation;
    state = { ...state, generation, token: randomUUID(), status };
    if (
      !(await storage.saveRegistration({
        applicationId,
        expectedToken: token,
        value: state,
        intent,
      }))
    )
      return false;
    token = state.token;
    return true;
  }
  function conflict(name: DiscordCommandName, replacement: boolean): Promise<Result> {
    state.intents = {};
    return report({
      state: 'conflict',
      command: name,
      action: replacement
        ? 'delete_replacement_and_register'
        : 'remove_or_rename_or_use_dedicated_application',
    });
  }
  async function report(status: DiscordRegistrationStatus): Promise<Result> {
    if (!(await options.allowed())) return forbidden;
    if (
      previous?.revision === revision &&
      previous.version === manifestVersion &&
      token === previous.token &&
      state.intents === previous.intents &&
      previous.status.state === status.state &&
      previous.status.command === status.command &&
      previous.status.action === status.action
    )
      return { ok: true, value: status };
    return (await save(status)) ? { ok: true, value: status } : changed;
  }
  const first = await provider.commands(applicationId, botToken);
  if (!first.ok) return first;
  for (const name of commandNames) {
    const plan = planCommand(name, applicationId, first.value, state, Date.now());
    if (plan.action === 'conflict')
      return conflict(
        name,
        Boolean(
          state.owned[name] &&
            first.value.some(
              (item) => item.name === name && item.type === 1 && item.id !== state.owned[name]?.id,
            ),
        ),
      );
  }
  const unchanged =
    previous?.status.state === 'registered' &&
    previous.revision === revision &&
    previous.version === manifestVersion &&
    commandNames.every((name) => {
      const plan = planCommand(name, applicationId, first.value, state, Date.now());
      return (
        plan.action === 'adopt' &&
        plan.command.id === state.owned[name]?.id &&
        plan.command.definition === state.owned[name]?.definition
      );
    });
  if (unchanged) return report({ state: 'registered' });
  if (!write) {
    for (const name of commandNames) {
      const plan = planCommand(name, applicationId, first.value, state, Date.now());
      if (plan.action === 'missing') return report({ state: 'missing', command: name });
      if (
        plan.action !== 'adopt' ||
        plan.command.id !== state.owned[name]?.id ||
        previous?.status.state !== 'registered'
      )
        return report({ state: 'pending', command: name });
    }
    return report({ state: 'registered' });
  }
  if (!(await options.allowed())) return forbidden;
  if (!(await save({ state: 'pending' }))) return changed;
  for (const name of commandNames) {
    const observed = await provider.commands(applicationId, botToken);
    if (!observed.ok) return observed;
    const plan = planCommand(name, applicationId, observed.value, state, Date.now());
    if (plan.action === 'conflict')
      return conflict(
        name,
        Boolean(
          state.owned[name] &&
            observed.value.some(
              (item) => item.name === name && item.type === 1 && item.id !== state.owned[name]?.id,
            ),
        ),
      );
    const old = state.owned[name];
    let command = plan.action === 'adopt' ? plan.command : undefined;
    if (plan.action === 'missing' || plan.action === 'update') {
      if (!(await options.allowed())) return forbidden;
      if (plan.action === 'missing' && old) {
        state.intents = {
          ...state.intents,
          [name]: {
            oldId: old.id,
            revision,
            version: manifestVersion,
            expiresAt: Date.now() + ttl,
          },
        };
        if (!(await save({ state: 'pending' }))) return changed;
      }
      if (plan.action === 'missing') {
        const latest = await provider.commands(applicationId, botToken);
        if (!latest.ok) return latest;
        if (
          latest.value.some(
            (entry) => entry.id === old?.id || (entry.type === 1 && entry.name === name),
          )
        )
          return conflict(name, Boolean(old));
      }
      const result = await provider.writeCommand(
        applicationId,
        botToken,
        name,
        plan.action === 'update' ? plan.id : undefined,
      );
      if (!result.ok) return result;
      command = verifiedCommand(result.value, name, applicationId) ?? undefined;
      if (!command || (plan.action === 'update' && command.id !== plan.id))
        return conflict(name, false);
    }
    if (!command) return changed;
    const replacing = old && old.id !== command.id ? { name, oldId: old.id } : undefined;
    state.owned = { ...state.owned, [name]: command };
    state.intents = { ...state.intents };
    delete state.intents[name];
    if (!(await options.allowed())) return forbidden;
    if (!(await save({ state: 'pending' }, replacing))) return changed;
  }
  return report({ state: 'registered' });
}
