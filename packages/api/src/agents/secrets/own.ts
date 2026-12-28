import { z } from 'zod';
import { isCommandSecretValue } from '@librechat/code/secrets';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { AgentSecretRecord, AllMethods, OwnAgentSecretRecord } from '@librechat/data-schemas';
import type { OwnAgentSecret, OwnAgentSecretsResponse } from 'librechat-data-provider';
import type { AgentSecretHandler, AgentSecretRequestContext, StoredId } from './refusal';
import { handleSecrets, requireSecrets, requireStoredAgent, SecretRefusal } from './refusal';
import { encryptCredential } from '~/crypto/credentials';
import { requireRoom } from './size';

export interface OwnAgentSecretHandlerDeps {
  db: Pick<
    AllMethods,
    | 'getAgents'
    | 'listAgentSecrets'
    | 'findSecretValues'
    | 'saveOwnAgentSecret'
    | 'listOwnAgentSecrets'
    | 'deleteOwnAgentSecret'
  >;
  /** The agents that a person may open. */
  findAccessibleResources: (query: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    requiredPermissions: number;
  }) => Promise<StoredId[]>;
}

export interface OwnAgentSecretHandlers {
  /** The secrets of one agent, with what this person saved for each. */
  forAgent: AgentSecretHandler;
  /** Every agent for which this person saved a value. */
  listAll: AgentSecretHandler;
  save: AgentSecretHandler;
  remove: AgentSecretHandler;
}

const saveBody = z.object({ value: z.string(), hosts: z.array(z.string()) }).strict();

function toOwn(
  agent: { id: string; name?: string | null },
  secret: AgentSecretRecord,
  own?: OwnAgentSecretRecord,
): OwnAgentSecret {
  const { name, hosts, note } = secret;
  const newHosts = own ? hosts.filter((host) => !own.hosts.includes(host)) : [];
  return {
    agentId: agent.id,
    name,
    hosts: own ? hosts.filter((host) => own.hosts.includes(host)) : hosts,
    ...(agent.name && { agentName: agent.name }),
    ...(note && { note }),
    ...(newHosts.length > 0 && { newHosts }),
    ...(own?.updatedAt && { setAt: own.updatedAt.toISOString() }),
  };
}

/**
 * Lets a person save a value of their own for a secret of an agent. It is used where they run the
 * agent on their own computer. The agent's editors get neither the value nor that there is one.
 */
export function createOwnAgentSecretHandlers({
  db,
  findAccessibleResources,
}: OwnAgentSecretHandlerDeps): OwnAgentSecretHandlers {
  function requireUser(req: AgentSecretRequestContext) {
    if (!req.user?.id) throw new SecretRefusal('invalid_request');
    return { userId: req.user.id, role: req.user.role };
  }

  const usable = (rows: AgentSecretRecord[]) => rows.filter(({ uses }) => uses.coding);
  /** On their own computer, the person who saved the agent's value uses that one. */
  const isAsked = ({ setBy }: AgentSecretRecord, userId: string, own?: OwnAgentSecretRecord) =>
    own != null || setBy !== userId;

  const forAgent = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    const { userId } = requireUser(req);
    const [secrets, own] = await Promise.all([
      db.listAgentSecrets([agent.id]),
      db.listOwnAgentSecrets({ userId, agentId: agent.id }),
    ]);
    const saved = new Map(own.map((row) => [row.name, row]));
    const body: OwnAgentSecretsResponse = {
      secrets: usable(secrets).flatMap((secret) => {
        const row = saved.get(secret.name);
        return isAsked(secret, userId, row) ? [toOwn(agent, secret, row)] : [];
      }),
    };
    return res.status(200).json(body);
  });

  const listAll = handleSecrets(async (req, res) => {
    const { userId, role } = requireUser(req);
    const own = await db.listOwnAgentSecrets({ userId });
    if (own.length === 0) return res.status(200).json({ secrets: [] });
    const [agents, accessible] = await Promise.all([
      db.getAgents({ id: { $in: [...new Set(own.map(({ agentId }) => agentId))] } }),
      findAccessibleResources({
        userId,
        role,
        resourceType: ResourceType.AGENT,
        requiredPermissions: PermissionBits.VIEW,
      }),
    ]);
    const allowed = new Set(accessible.map(String));
    const open = agents.filter(({ _id }) => allowed.has(String(_id)));
    const secrets = usable(await db.listAgentSecrets(open.map(({ id }) => id)));
    const saved = new Map(own.map((row) => [`${row.agentId}:${row.name}`, row]));
    const byAgent = new Map(open.map((agent) => [agent.id, agent]));
    const listed = secrets.flatMap((secret) => {
      const agent = byAgent.get(secret.agentId);
      const key = `${secret.agentId}:${secret.name}`;
      const row = saved.get(key);
      saved.delete(key);
      return agent && isAsked(secret, userId, row) ? [toOwn(agent, secret, row)] : [];
    });
    /** What is left belongs to nothing the person can open now. They can still remove it. */
    const rest = [...saved.values()].map(({ agentId, name, updatedAt }) => {
      const agentName = byAgent.get(agentId)?.name;
      return {
        agentId,
        name,
        hosts: [],
        ...(agentName && { agentName }),
        ...(updatedAt && { setAt: updatedAt.toISOString() }),
      };
    });
    const body: OwnAgentSecretsResponse = { secrets: [...listed, ...rest] };
    return res.status(200).json(body);
  });

  const save = handleSecrets(async (req, res) => {
    const agent = requireStoredAgent(req);
    requireSecrets(req);
    const { userId } = requireUser(req);
    const parsed = saveBody.safeParse(req.body);
    if (!parsed.success) throw new SecretRefusal('invalid_request');
    const { value, hosts } = parsed.data;
    if (!isCommandSecretValue(value)) throw new SecretRefusal('invalid_value');
    const key = { userId, agentId: agent.id, name: req.params.name };
    const find = async () =>
      usable(await db.listAgentSecrets([agent.id])).find(({ name }) => name === key.name);
    const secret = await find();
    if (secret == null) throw new SecretRefusal('secret_not_found');
    /** Only what the person was shown and what still applies, in case an editor changed it since. */
    const approved = secret.hosts.filter((host) => hosts.includes(host));
    if (approved.length === 0) throw new SecretRefusal('invalid_hosts');
    const next = { name: key.name, hosts: approved, value };
    await requireRoom(db, { userId, agentId: agent.id, isOwn: true }, next);
    const sealed = await encryptCredential(value, req.config?.credentials?.writeFormat);
    const row = await db.saveOwnAgentSecret({ ...key, value: sealed, hosts: approved });
    /** The secret, or its agent, can have been removed meanwhile, with what was saved for it. */
    if ((await find()) == null) {
      await db.deleteOwnAgentSecret({ ...key, value: sealed });
      throw new SecretRefusal('secret_not_found');
    }
    return res.status(200).json(toOwn(agent, secret, row));
  });

  const remove = handleSecrets(async (req, res) => {
    const { userId } = requireUser(req);
    const { id: agentId, name } = req.params;
    await db.deleteOwnAgentSecret({ userId, agentId, name });
    return res.status(204).end();
  });

  return { forAgent, listAll, save, remove };
}
