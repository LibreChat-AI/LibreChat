import { z } from 'zod';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import {
  isCommandSecretHost,
  isCommandSecretName,
  isCommandSecretValue,
  COMMAND_SECRET_MAX_HOSTS,
} from '@librechat/code/secrets';
import type {
  AgentSecretRecord,
  AgentSecretSettings,
  AllMethods,
  IAclEntry,
} from '@librechat/data-schemas';
import type {
  AgentSecret,
  AgentSecretAudience,
  AgentSecretsResponse,
} from 'librechat-data-provider';
import type { AgentSecretHandler, AgentSecretRequestContext } from './refusal';
import type { RecordAuditEntry } from '~/admin/audit';
import {
  getSecretLimits,
  handleSecrets,
  requireSecrets,
  requireStoredAgent,
  SecretRefusal,
} from './refusal';
import { encryptCredential } from '~/crypto/credentials';
import { createAdminAuditEmitter } from '~/admin/audit';
import { requireRoom } from './size';

export interface AgentSecretHandlerDeps {
  db: Pick<
    AllMethods,
    | 'getAgent'
    | 'getUserNames'
    | 'listAgentSecrets'
    | 'findSecretValues'
    | 'createAgentSecret'
    | 'changeAgentSecret'
    | 'deleteAgentSecret'
    | 'replaceAgentSecret'
    | 'findEntriesByResource'
  >;
  recordAuditEntry?: RecordAuditEntry;
}

export interface AgentSecretHandlers {
  list: AgentSecretHandler;
  create: AgentSecretHandler;
  update: AgentSecretHandler;
  remove: AgentSecretHandler;
}

const settingsBody = z
  .object({
    hosts: z.array(z.string()),
    uses: z.object({ coding: z.boolean() }).strict(),
    note: z.string().optional(),
    value: z.string().optional(),
  })
  .strict();
const createBody = settingsBody.extend({ name: z.string(), value: z.string() });

function countAudience(entries: IAclEntry[]): AgentSecretAudience {
  const seen = new Set<string>();
  const audience: AgentSecretAudience = { public: false, users: 0, groups: 0, roles: 0 };
  for (const { principalType, principalId, permBits } of entries) {
    const id = `${principalType}:${String(principalId ?? '')}`;
    if ((permBits & PermissionBits.VIEW) === 0 || seen.has(id)) continue;
    seen.add(id);
    if (principalType === PrincipalType.PUBLIC) audience.public = true;
    if (principalType === PrincipalType.USER) audience.users += 1;
    if (principalType === PrincipalType.GROUP) audience.groups += 1;
    if (principalType === PrincipalType.ROLE) audience.roles += 1;
  }
  return audience;
}

function toSecret(row: AgentSecretRecord, names: Map<string, string>): AgentSecret {
  const { name, hosts, uses, note, setBy, setAt, lost } = row;
  const by = setBy && names.get(setBy);
  return {
    name,
    hosts,
    uses: { coding: uses.coding },
    saved: setBy != null,
    ...(note && { note }),
    ...(lost && { lost }),
    ...(setAt && { setAt: setAt.toISOString() }),
    ...(setBy && { setBy: { id: setBy, ...(by && { name: by }) } }),
  };
}

/**
 * Lets the editors of an agent save, change and remove its secrets. No answer holds a value or a
 * part of one. The routes require the right to edit the agent.
 */
export function createAgentSecretHandlers({
  db,
  recordAuditEntry,
}: AgentSecretHandlerDeps): AgentSecretHandlers {
  const audit = createAdminAuditEmitter({ recordAuditEntry, logPrefix: '[agentSecrets]' });

  /** The same rules as the computer that runs the command, so that nothing it refuses is saved. */
  function readSettings(
    req: AgentSecretRequestContext,
    { hosts, uses, note }: z.infer<typeof settingsBody>,
  ): AgentSecretSettings {
    const unique = [...new Set(hosts)];
    if (unique.length > COMMAND_SECRET_MAX_HOSTS || !unique.every(isCommandSecretHost)) {
      throw new SecretRefusal('invalid_hosts');
    }
    if (uses.coding && unique.length === 0) throw new SecretRefusal('hosts_needed');
    const text = note?.trim();
    if (text && text.length > getSecretLimits(req).maxNoteLength) {
      throw new SecretRefusal('note_too_long');
    }
    return { hosts: unique, uses, ...(text && { note: text }) };
  }

  const seal = (req: AgentSecretRequestContext, value: string): Promise<string> => {
    if (!isCommandSecretValue(value)) throw new SecretRefusal('invalid_value');
    return encryptCredential(value, req.config?.credentials?.writeFormat);
  };

  function requireActor(req: AgentSecretRequestContext): string {
    if (!req.user?.id) throw new SecretRefusal('invalid_request');
    return req.user.id;
  }

  async function record(
    req: AgentSecretRequestContext,
    action: 'agent_secret.set' | 'agent_secret.removed',
    { name, hosts }: { name: string; hosts?: string[] },
  ): Promise<void> {
    const agent = requireStoredAgent(req);
    await audit(req, {
      action,
      severity: 'warning',
      target: { type: 'agent_secret', id: `${agent.id}:${name}`, name: agent.name ?? agent.id },
      metadata: { secret: name, ...(hosts && { hosts: hosts.join(',') }) },
    });
  }

  async function answer(row: AgentSecretRecord): Promise<AgentSecret> {
    return toSecret(row, await db.getUserNames(row.setBy ? [row.setBy] : []));
  }

  const list = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    const [rows, chatEntries, apiEntries] = await Promise.all([
      db.listAgentSecrets([agent.id]),
      db.findEntriesByResource(ResourceType.AGENT, String(agent._id)),
      db.findEntriesByResource(ResourceType.REMOTE_AGENT, String(agent._id)),
    ]);
    const names = await db.getUserNames([...new Set(rows.flatMap(({ setBy }) => setBy ?? []))]);
    const { maxPerAgent, maxNoteLength } = getSecretLimits(req);
    const body: AgentSecretsResponse = {
      secrets: rows.map((row) => toSecret(row, names)),
      audience: countAudience([...chatEntries, ...apiEntries]),
      limits: { maxPerAgent, maxNoteLength },
    };
    return res.status(200).json(body);
  });

  const create = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    requireSecrets(req);
    const setBy = requireActor(req);
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) throw new SecretRefusal('invalid_request');
    const { name } = parsed.data;
    if (!isCommandSecretName(name)) throw new SecretRefusal('invalid_name');
    const settings = readSettings(req, parsed.data);
    const [value, before] = await Promise.all([
      seal(req, parsed.data.value),
      db.listAgentSecrets([agent.id]),
    ]);
    if (before.some((row) => row.name === name)) throw new SecretRefusal('name_taken');
    const { maxPerAgent } = getSecretLimits(req);
    if (before.length >= maxPerAgent) throw new SecretRefusal('too_many_secrets');
    const next = { name, hosts: settings.hosts, value: parsed.data.value };
    await requireRoom(db, { agentId: agent.id, userId: setBy, isOwn: false }, next);
    const row = await db.createAgentSecret({ ...settings, agentId: agent.id, name, value, setBy });
    if (row == null) throw new SecretRefusal('name_taken');
    /**
     * What ran at the same time has not seen this secret: a deletion of the agent, or a save that
     * also found room for one more. Only this value is taken back, not a later one in its place.
     */
    const [current, stored] = await Promise.all([
      db.getAgent({ id: agent.id }),
      db.listAgentSecrets([agent.id]),
    ]);
    if (current == null || stored.length > maxPerAgent) {
      await db.deleteAgentSecret({ agentId: agent.id, name, value });
      throw new SecretRefusal(current == null ? 'agent_not_found' : 'too_many_secrets');
    }
    await record(req, 'agent_secret.set', row);
    return res.status(201).json(await answer(row));
  });

  const update = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    requireSecrets(req);
    const actor = requireActor(req);
    const parsed = settingsBody.safeParse(req.body);
    if (!parsed.success) throw new SecretRefusal('invalid_request');
    const settings = readSettings(req, parsed.data);
    const key = { agentId: agent.id, name: req.params.name };
    const { value } = parsed.data;
    const replace = async (entered: string) => {
      const sealed = await seal(req, entered);
      const next = { name: key.name, hosts: settings.hosts, value: entered };
      await requireRoom(db, { agentId: agent.id, userId: actor, isOwn: false }, next);
      return db.replaceAgentSecret({ ...settings, ...key, value: sealed, setBy: actor });
    };
    const row = await (value == null
      ? db.changeAgentSecret({ ...settings, ...key, actor })
      : replace(value));
    if (row == null) {
      const rows = await db.listAgentSecrets([agent.id]);
      const exists = rows.some(({ name }) => name === key.name);
      throw new SecretRefusal(exists ? 'value_needed' : 'secret_not_found');
    }
    await record(req, 'agent_secret.set', row);
    return res.status(200).json(await answer(row));
  });

  const remove = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    const { name } = req.params;
    if (await db.deleteAgentSecret({ agentId: agent.id, name })) {
      await record(req, 'agent_secret.removed', { name });
    }
    return res.status(204).end();
  });

  return { list, create, update, remove };
}
