import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import {
  Tools,
  Constants,
  PrincipalType,
  ResourceType,
  PermissionBits,
  TOOL_KEY_LIMITS,
  buildServerNameAliases,
} from 'librechat-data-provider';
import type {
  AgentToolKeys,
  AgentSecretAudience,
  AgentSecretField,
  AgentSecretsResponse,
  AgentSecretStatus,
} from 'librechat-data-provider';
import type { AgentSecretRecord, AllMethods, IAclEntry, IUser } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ListServerTools } from '~/agents/authority/groups';
import type { ParsedServerConfig } from '~/mcp/types';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types/http';
import type { AgentSecretValues } from './store';
import type { ServerKeyReader } from './server';
import type { WebSearchEnv } from '~/web/web';
import type { ToolManifest } from './slots';
import { getCredentialChoice, getCredentialSlot, getSlotFields } from './slots';
import { getServerFields, getServerSlot, sealServerKey } from './server';
import { createAdminAuditEmitter } from '~/admin/audit';
import { getSafeErrorMetadata } from '~/utils/errors';
import { detachOnAbort } from '~/utils/promises';
import { loadOwnWebSearchAuth } from '~/web/own';
import { AgentCredentialError } from './errors';
import { splitMCPToolKey } from '~/mcp/utils';
import { allowsToolKeys } from './allowed';
import { sealAgentSecret } from './store';

interface StoredAgent {
  _id: IAclEntry['resourceId'];
  id: string;
  name?: string | null;
  tools?: string[];
  tool_keys?: AgentToolKeys;
}

/** The route's own check has run before, and has put the agent it loaded here. */
export type AgentSecretRequestContext = Request &
  Pick<ServerRequest, 'config' | 'user'> & {
    resourceAccess?: { resourceInfo?: StoredAgent };
  };

export interface AgentSecretHandlerDeps {
  db: Pick<
    AllMethods,
    | 'getAgent'
    | 'getUserNames'
    | 'saveAgentSecret'
    | 'listAgentSecrets'
    | 'deleteAgentSecret'
    | 'findEntriesByResource'
  >;
  /** The built-in tools by their key, with the fields each one takes. */
  manifest: ToolManifest;
  /** MCP servers, for the keys of an agent that uses them. Absent, they take none. */
  mcp?: {
    /** Whether the editor may use MCP servers at all. */
    canUse: (req: AgentSecretRequestContext) => Promise<boolean>;
    /** The servers that this person can reach, by name. */
    resolve: (
      userId: string,
      user: IUser,
    ) => Promise<Record<string, ParsedServerConfig | undefined>>;
    readKey: ServerKeyReader;
    listTools: ListServerTools;
  };
  env: WebSearchEnv;
  recordAuditEntry?: RecordAuditEntry;
}

type Handler = (req: AgentSecretRequestContext, res: Response) => Promise<Response>;

export interface AgentSecretHandlers {
  list: Handler;
  save: Handler;
  remove: Handler;
}

type RefusalCode =
  | 'agent_not_found'
  | 'agent_keys_disabled'
  | 'unknown_slot'
  | 'invalid_fields'
  | 'value_too_long'
  | 'too_many_keys'
  | 'internal_error';

const REFUSALS: Record<RefusalCode, { status: number; error: string }> = {
  agent_not_found: { status: 404, error: 'Agent not found' },
  agent_keys_disabled: { status: 403, error: 'Agent keys are turned off on this server' },
  unknown_slot: { status: 400, error: 'This tool takes no key' },
  invalid_fields: { status: 400, error: 'Some fields are missing or not known' },
  value_too_long: { status: 400, error: 'A value is too long' },
  too_many_keys: { status: 400, error: 'This agent has too many keys' },
  internal_error: { status: 500, error: 'The request could not be completed' },
};

/** `fields` names what is wrong with the request, never what was sent. */
class SecretRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    readonly fields?: string[],
  ) {
    super(code);
    this.name = 'SecretRefusal';
  }
}

type Servers = ReadonlyMap<string, ParsedServerConfig | undefined>;
const NO_SERVERS: Servers = new Map();

const isServerSlot = (slot: string): boolean => slot.startsWith(Constants.mcp_prefix);
const getServerName = (slot: string): string => slot.slice(Constants.mcp_prefix.length);

/** The slots of an agent's tools. Those of one MCP server share the slot of the server. */
function getAttachedSlots({ tools = [] }: StoredAgent, servers: Servers): Set<string> {
  const names = [...servers.keys()];
  const aliases = buildServerNameAliases(names);
  return new Set(
    tools.map((tool) => {
      const [, name] = tool.includes(Constants.mcp_delimiter)
        ? splitMCPToolKey(tool, [...names, ...aliases.keys()])
        : [];
      if (!name) return getCredentialSlot(tool);
      return getServerSlot(servers.has(name) ? name : (aliases.get(name) ?? name));
    }),
  );
}

/** How long a server may take to list its tools for a new key, where the deployment sets no time. */
const LIST_TIMEOUT_MS = 10_000;

const saveBody = z.object({ fields: z.record(z.string(), z.string()) }).strict();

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

/**
 * Lets the editors of an agent save, replace and remove the keys of its tools. No answer holds a
 * value or a part of one. The routes require the right to edit the agent.
 */
export function createAgentSecretHandlers({
  db,
  env,
  manifest,
  mcp,
  recordAuditEntry,
}: AgentSecretHandlerDeps): AgentSecretHandlers {
  const audit = createAdminAuditEmitter({ recordAuditEntry, logPrefix: '[agentSecrets]' });

  async function getServers({ user }: AgentSecretRequestContext): Promise<Servers> {
    return new Map(user && mcp ? Object.entries(await mcp.resolve(user.id, user)) : []);
  }

  function describe(
    req: AgentSecretRequestContext,
    slot: string,
    servers: Servers,
  ): AgentSecretField[] | undefined {
    if (!isServerSlot(slot)) {
      return getSlotFields(slot, { env, manifest, webSearch: req.config?.webSearch });
    }
    const server = servers.get(getServerName(slot));
    return server && getServerFields(server);
  }

  /** Why the key of a server is not used, which only the stored value tells. */
  async function findProblem(
    agentId: string,
    slot: string,
    servers: Servers,
  ): Promise<AgentSecretStatus['problem']> {
    const serverName = getServerName(slot);
    const server = servers.get(serverName);
    if (!server || !mcp) return 'server_not_allowed';
    try {
      await mcp.readKey({ agentId, serverName, server });
      return undefined;
    } catch (error) {
      const code = error instanceof AgentCredentialError ? error.code : 'key_unreadable';
      return code === 'server_changed' || code === 'server_not_allowed' ? code : 'key_unreadable';
    }
  }

  /** Asks the server itself, so that the editor sees whether the key works and for which tools. */
  async function listTools(
    req: AgentSecretRequestContext,
    agentId: string,
    slot: string,
    server: ParsedServerConfig,
  ): Promise<string[] | null> {
    const { user, config } = req;
    if (!user || !mcp) return null;
    const timeoutMs = config?.mcpSettings?.catalogRecovery?.discoveryTimeoutMs ?? LIST_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    const own = { ...server, agentKey: { agentId, allowed: true } };
    try {
      return await detachOnAbort(mcp.listTools(user, getServerName(slot), own, signal), signal);
    } catch (error) {
      logger.warn('[agentSecrets] An MCP server did not answer', getSafeErrorMetadata(error));
      return null;
    }
  }

  function toStatus({
    req,
    agent,
    slot,
    row,
    names,
    servers,
    problem,
  }: {
    req: AgentSecretRequestContext;
    agent: StoredAgent;
    slot: string;
    row?: AgentSecretRecord;
    names: Map<string, string>;
    servers: Servers;
    problem?: AgentSecretStatus['problem'];
  }): AgentSecretStatus {
    const { setBy, updatedAt, lost, fields = [] } = row ?? {};
    const choice = getCredentialChoice(agent.tool_keys, slot);
    const name = setBy && names.get(setBy);
    return {
      slot,
      attached: getAttachedSlots(agent, servers).has(slot),
      fields: describe(req, slot, servers) ?? [],
      ...(choice && { choice }),
      ...(problem && { problem }),
      ...(lost && { lost }),
      ...(row &&
        !lost && {
          secret: {
            fields,
            ...(updatedAt && { updatedAt: updatedAt.toISOString() }),
            ...(setBy && { setBy: { id: setBy, ...(name && { name }) } }),
          },
        }),
    };
  }

  /** Everything a key needs to be used, so that one that cannot work is not saved. */
  async function readFields(
    req: AgentSecretRequestContext,
    slot: string,
    known: AgentSecretField[],
  ): Promise<AgentSecretValues> {
    const parsed = saveBody.safeParse(req.body);
    if (!parsed.success) throw new SecretRefusal('invalid_fields');
    const names = new Set(known.map(({ name }) => name));
    const entries = Object.entries(parsed.data.fields).map(
      ([name, value]) => [name, value.trim()] as const,
    );
    const unknown = entries.flatMap(([name]) => (names.has(name) ? [] : [name]));
    if (unknown.length > 0) throw new SecretRefusal('invalid_fields', unknown);

    const { maxValueLength } = getLimits(req);
    const long = entries.flatMap(([name, value]) => (value.length > maxValueLength ? [name] : []));
    if (long.length > 0) throw new SecretRefusal('value_too_long', long);

    const values = Object.fromEntries(entries.filter(([, value]) => value !== ''));
    const missing = known.flatMap(({ name, required }) =>
      required && !values[name] ? [name] : [],
    );
    if (missing.length > 0) throw new SecretRefusal('invalid_fields', missing);
    if (Object.keys(values).length === 0) throw new SecretRefusal('invalid_fields');

    if (slot === Tools.web_search) {
      const { authenticated, gaps } = await loadOwnWebSearchAuth({
        owner: { kind: 'agent', values },
        userId: req.user?.id ?? '',
        config: req.config?.webSearch,
        env,
      });
      if (!authenticated) {
        const fields = gaps.flatMap(({ field }) => (field ? [field] : []));
        throw new SecretRefusal('invalid_fields', [...new Set(fields)]);
      }
    }
    return values;
  }

  const getLimits = ({ config }: AgentSecretRequestContext) =>
    config?.endpoints?.agents?.toolKeys ?? TOOL_KEY_LIMITS;

  function requireAgent(req: AgentSecretRequestContext): StoredAgent {
    const agent = req.resourceAccess?.resourceInfo;
    if (agent == null) throw new SecretRefusal('agent_not_found');
    return agent;
  }

  function fail(res: Response, error: unknown): Response {
    const refusal = error instanceof SecretRefusal ? error : new SecretRefusal('internal_error');
    if (refusal !== error) {
      logger.error('[agentSecrets] A request failed', getSafeErrorMetadata(error));
    }
    const { status, error: message } = REFUSALS[refusal.code];
    const { code, fields } = refusal;
    return res.status(status).json({ error: message, code, ...(fields?.length && { fields }) });
  }

  const handle =
    (work: Handler): Handler =>
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        return await work(req, res);
      } catch (error) {
        return fail(res, error);
      }
    };

  const list = handle(async (req, res) => {
    const agent = requireAgent(req);
    const [rows, chatEntries, apiEntries] = await Promise.all([
      db.listAgentSecrets(agent.id),
      db.findEntriesByResource(ResourceType.AGENT, agent._id),
      db.findEntriesByResource(ResourceType.REMOTE_AGENT, agent._id),
    ]);
    const saved = new Map(rows.map((row) => [row.slot, row]));
    const usesServers =
      agent.tools?.some((tool) => tool.includes(Constants.mcp_delimiter)) ||
      rows.some(({ slot }) => isServerSlot(slot));
    const [names, servers] = await Promise.all([
      db.getUserNames([...new Set(rows.flatMap(({ setBy }) => setBy ?? []))]),
      usesServers ? getServers(req) : NO_SERVERS,
    ]);
    const slots = [...new Set([...getAttachedSlots(agent, servers), ...saved.keys()])].filter(
      (slot) => saved.has(slot) || describe(req, slot, servers) != null,
    );
    const problems = new Map(
      await Promise.all(
        rows
          .filter(({ slot, lost }) => isServerSlot(slot) && !lost)
          .map(async ({ slot }) => [slot, await findProblem(agent.id, slot, servers)] as const),
      ),
    );
    const body: AgentSecretsResponse = {
      slots: slots.map((slot) =>
        toStatus({
          req,
          agent,
          slot,
          names,
          servers,
          row: saved.get(slot),
          problem: problems.get(slot),
        }),
      ),
      audience: countAudience([...chatEntries, ...apiEntries]),
    };
    return res.status(200).json(body);
  });

  const save = handle(async (req, res) => {
    const agent = requireAgent(req);
    const { slot } = req.params;
    const setBy = req.user?.id;
    if (!allowsToolKeys(req.config)) throw new SecretRefusal('agent_keys_disabled');
    const canUse = !isServerSlot(slot) || (await mcp?.canUse(req)) === true;
    const servers = isServerSlot(slot) && canUse ? await getServers(req) : NO_SERVERS;
    const known = describe(req, slot, servers);
    if (known == null || !setBy) throw new SecretRefusal('unknown_slot');
    const server = isServerSlot(slot) ? servers.get(getServerName(slot)) : undefined;
    const [values, rows] = await Promise.all([
      readFields(req, slot, known),
      db.listAgentSecrets(agent.id),
    ]);
    const { maxPerAgent } = getLimits(req);
    const isNew = !rows.some((existing) => existing.slot === slot);
    if (isNew && rows.length >= maxPerAgent) throw new SecretRefusal('too_many_keys');
    const format = req.config?.credentials?.writeFormat;
    const value = server
      ? await sealServerKey(server, values, format)
      : await sealAgentSecret(values, format);
    const row = await db.saveAgentSecret({
      slot,
      setBy,
      value,
      agentId: agent.id,
      fields: Object.keys(values),
    });
    /**
     * What ran at the same time has not seen this key: a deletion of the agent, or a save for
     * another tool that also found room for one more. Only this key is taken back, not one that
     * another editor has put in its place since.
     */
    const [current, stored] = await Promise.all([
      db.getAgent({ id: agent.id }),
      isNew ? db.listAgentSecrets(agent.id) : rows,
    ]);
    const isOver = isNew && stored.length > maxPerAgent;
    if (current == null || isOver) {
      await db.deleteAgentSecret({ agentId: agent.id, slot, value });
      throw new SecretRefusal(current == null ? 'agent_not_found' : 'too_many_keys');
    }
    await audit(req, {
      action: 'agent_secret.set',
      severity: 'warning',
      target: { type: 'agent_secret', id: `${agent.id}:${slot}`, name: agent.name ?? agent.id },
      metadata: { slot, fields: Object.keys(values).join(',') },
    });
    const [names, tools] = await Promise.all([
      db.getUserNames([setBy]),
      server && listTools(req, agent.id, slot, server),
    ]);
    const status = toStatus({ req, agent, slot, row, names, servers });
    return res.status(200).json(tools === undefined ? status : { ...status, tools });
  });

  const remove = handle(async (req, res) => {
    const agent = requireAgent(req);
    const { slot } = req.params;
    const deleted = await db.deleteAgentSecret({ agentId: agent.id, slot });
    if (deleted) {
      await audit(req, {
        action: 'agent_secret.removed',
        severity: 'warning',
        target: { type: 'agent_secret', id: `${agent.id}:${slot}`, name: agent.name ?? agent.id },
        metadata: { slot },
      });
    }
    const servers = isServerSlot(slot) ? await getServers(req) : NO_SERVERS;
    return res.status(200).json(toStatus({ req, agent, slot, names: new Map(), servers }));
  });

  return { list, save, remove };
}
