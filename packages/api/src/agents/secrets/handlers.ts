import { z } from 'zod';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import {
  isCommandSecretHost,
  isCommandSecretName,
  isCommandSecretValue,
  COMMAND_SECRET_MAX_HOSTS,
} from '@librechat/code/secrets';
import type {
  AgentSecretFieldUse,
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
import type { SecretToolDeps, SecretTools } from './tools';
import type { RecordAuditEntry } from '~/admin/audit';
import {
  getSecretLimits,
  handleSecrets,
  requireSecrets,
  requireStoredAgent,
  SecretRefusal,
} from './refusal';
import { encryptCredential } from '~/crypto/credentials';
import { isServerTool, loadSecretTools } from './tools';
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
  /** What built-in tools and MCP servers ask for. */
  tools: SecretToolDeps;
  recordAuditEntry?: RecordAuditEntry;
}

export interface AgentSecretHandlers {
  list: AgentSecretHandler;
  create: AgentSecretHandler;
  update: AgentSecretHandler;
  remove: AgentSecretHandler;
}

const fieldBody = z
  .object({ tool: z.string(), field: z.string(), renew: z.literal(true).optional() })
  .strict();
const settingsBody = z
  .object({
    hosts: z.array(z.string()),
    uses: z
      .object({ coding: z.boolean(), fields: z.array(fieldBody).max(100).optional() })
      .strict(),
    note: z.string().optional(),
    value: z.string().optional(),
  })
  .strict();
const createBody = settingsBody.extend({ name: z.string(), value: z.string() });

const toText = ({ tool, field }: AgentSecretFieldUse): string => `${tool}:${field}`;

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

function toSecret(
  row: AgentSecretRecord,
  names: Map<string, string>,
  tools: SecretTools,
): AgentSecret {
  const { name, hosts, uses, note, setBy, setAt, lost } = row;
  const by = setBy && names.get(setBy);
  return {
    name,
    hosts,
    uses: {
      coding: uses.coding,
      fields: (uses.fields ?? []).map(({ tool, field, target }) => {
        const current = tools.getTarget(tool);
        const isChanged = current != null && current !== target;
        return { tool, field, ...(isChanged && { changed: true as const }) };
      }),
    },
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
  tools: toolDeps,
  recordAuditEntry,
}: AgentSecretHandlerDeps): AgentSecretHandlers {
  const audit = createAdminAuditEmitter({ recordAuditEntry, logPrefix: '[agentSecrets]' });

  /** The same rules as the computer that runs the command, so that nothing it refuses is saved. */
  function readSettings(
    req: AgentSecretRequestContext,
    { hosts, uses, note }: z.infer<typeof settingsBody>,
    fields: AgentSecretFieldUse[],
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
    return {
      hosts: unique,
      uses: { coding: uses.coding, fields },
      ...(text && { note: text }),
    };
  }

  /**
   * The fields that a secret is to fill. One that it filled before stays tied to where the server
   * was then, unless the editor allows the new place or enters the value again.
   */
  function readFields(
    tools: SecretTools,
    { uses, value }: z.infer<typeof settingsBody>,
    before: AgentSecretFieldUse[] = [],
  ): AgentSecretFieldUse[] {
    if (uses.fields == null) return before;
    const chosen = new Map(uses.fields.map((use) => [`${use.tool}\n${use.field}`, use]));
    return [...chosen.values()].map(({ tool, field, renew }) => {
      const known = before.find((use) => use.tool === tool && use.field === field);
      const isFound = tools.find(tool, field) != null;
      if (known && (!isFound || (!renew && value == null))) return known;
      if (!isFound) throw new SecretRefusal('invalid_tool');
      const target = tools.getTarget(tool);
      return { tool, field, ...(target && { target }) };
    });
  }

  const loadTools = (
    req: AgentSecretRequestContext,
    named: readonly string[] = [],
  ): Promise<SecretTools> => loadSecretTools(toolDeps, req, named.some(isServerTool));
  const getUsed = (rows: AgentSecretRecord[]): string[] =>
    rows.flatMap(({ uses }) => uses.fields?.map(({ tool }) => tool) ?? []);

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
    { name, hosts, uses }: { name: string } & Partial<AgentSecretSettings>,
  ): Promise<void> {
    const used = [...(uses?.coding ? ['coding'] : []), ...(uses?.fields?.map(toText) ?? [])];
    const agent = requireStoredAgent(req);
    await audit(req, {
      action,
      severity: 'warning',
      target: { type: 'agent_secret', id: `${agent.id}:${name}`, name: agent.name ?? agent.id },
      metadata: {
        secret: name,
        ...(hosts && { hosts: hosts.join(',') }),
        ...(uses && { uses: used.join(',') }),
      },
    });
  }

  async function answer(row: AgentSecretRecord, tools: SecretTools): Promise<AgentSecret> {
    return toSecret(row, await db.getUserNames(row.setBy ? [row.setBy] : []), tools);
  }

  const list = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    const [rows, chatEntries, apiEntries] = await Promise.all([
      db.listAgentSecrets([agent.id]),
      db.findEntriesByResource(ResourceType.AGENT, String(agent._id)),
      db.findEntriesByResource(ResourceType.REMOTE_AGENT, String(agent._id)),
    ]);
    /** One that is about to be added to the agent can be asked for by its key. */
    const { tool } = req.query;
    const used = [...getUsed(rows), ...(typeof tool === 'string' ? [tool] : [])];
    const [names, tools] = await Promise.all([
      db.getUserNames([...new Set(rows.flatMap(({ setBy }) => setBy ?? []))]),
      loadTools(req, [...(agent.tools ?? []), ...used]),
    ]);
    const { maxPerAgent, maxNoteLength } = getSecretLimits(req);
    const body: AgentSecretsResponse = {
      secrets: rows.map((row) => toSecret(row, names, tools)),
      tools: tools.list(agent, used),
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
    const [value, before, tools] = await Promise.all([
      seal(req, parsed.data.value),
      db.listAgentSecrets([agent.id]),
      loadTools(
        req,
        parsed.data.uses.fields?.map(({ tool }) => tool),
      ),
    ]);
    const settings = readSettings(req, parsed.data, readFields(tools, parsed.data));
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
    return res.status(201).json(await answer(row, tools));
  });

  const update = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    requireSecrets(req);
    const actor = requireActor(req);
    const parsed = settingsBody.safeParse(req.body);
    if (!parsed.success) throw new SecretRefusal('invalid_request');
    const key = { agentId: agent.id, name: req.params.name };
    const { value, uses } = parsed.data;
    const rows = await db.listAgentSecrets([agent.id]);
    const before = rows.find(({ name }) => name === key.name);
    if (before == null) throw new SecretRefusal('secret_not_found');
    const named = [...(uses.fields ?? []), ...(before.uses.fields ?? [])].map(({ tool }) => tool);
    const tools = await loadTools(req, named);
    const fields = readFields(tools, parsed.data, before.uses.fields);
    const settings = readSettings(req, parsed.data, fields);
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
      const current = await db.listAgentSecrets([agent.id]);
      const exists = current.some(({ name }) => name === key.name);
      throw new SecretRefusal(exists ? 'value_needed' : 'secret_not_found');
    }
    await record(req, 'agent_secret.set', row);
    return res.status(200).json(await answer(row, tools));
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
