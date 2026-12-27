import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import {
  Tools,
  PrincipalType,
  ResourceType,
  PermissionBits,
  TOOL_KEY_LIMITS,
} from 'librechat-data-provider';
import type {
  AgentToolKeys,
  AgentSecretAudience,
  AgentSecretField,
  AgentSecretsResponse,
  AgentSecretStatus,
} from 'librechat-data-provider';
import type { AgentSecretRecord, AllMethods, IAclEntry } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { RecordAuditEntry } from '~/admin/audit';
import type { ServerRequest } from '~/types/http';
import type { AgentSecretValues } from './store';
import type { WebSearchEnv } from '~/web/web';
import type { ToolManifest } from './slots';
import { getCredentialChoice, getCredentialSlot, getSlotFields } from './slots';
import { createAdminAuditEmitter } from '~/admin/audit';
import { getSafeErrorMetadata } from '~/utils/errors';
import { loadOwnWebSearchAuth } from '~/web/own';
import { allowsToolKeys } from './resolve';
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
  recordAuditEntry,
}: AgentSecretHandlerDeps): AgentSecretHandlers {
  const audit = createAdminAuditEmitter({ recordAuditEntry, logPrefix: '[agentSecrets]' });

  const describe = (req: AgentSecretRequestContext, slot: string) =>
    getSlotFields(slot, { env, manifest, webSearch: req.config?.webSearch });

  function toStatus({
    req,
    agent,
    slot,
    row,
    names,
  }: {
    req: AgentSecretRequestContext;
    agent: StoredAgent;
    slot: string;
    row?: AgentSecretRecord;
    names: Map<string, string>;
  }): AgentSecretStatus {
    const { setBy, updatedAt, lost, fields = [] } = row ?? {};
    const choice = getCredentialChoice(agent.tool_keys, slot);
    const name = setBy && names.get(setBy);
    return {
      slot,
      attached: agent.tools?.some((tool) => getCredentialSlot(tool) === slot) ?? false,
      fields: describe(req, slot) ?? [],
      ...(choice && { choice }),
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
    const names = await db.getUserNames([...new Set(rows.flatMap(({ setBy }) => setBy ?? []))]);
    const saved = new Map(rows.map((row) => [row.slot, row]));
    const attached = (agent.tools ?? []).map(getCredentialSlot);
    const slots = [...new Set([...attached, ...saved.keys()])].filter(
      (slot) => saved.has(slot) || describe(req, slot) != null,
    );
    const body: AgentSecretsResponse = {
      slots: slots.map((slot) => toStatus({ req, agent, slot, row: saved.get(slot), names })),
      audience: countAudience([...chatEntries, ...apiEntries]),
    };
    return res.status(200).json(body);
  });

  const save = handle(async (req, res) => {
    const agent = requireAgent(req);
    const { slot } = req.params;
    const setBy = req.user?.id;
    if (!allowsToolKeys(req.config)) throw new SecretRefusal('agent_keys_disabled');
    const known = describe(req, slot);
    if (known == null || !setBy) throw new SecretRefusal('unknown_slot');
    const [values, rows] = await Promise.all([
      readFields(req, slot, known),
      db.listAgentSecrets(agent.id),
    ]);
    const { maxPerAgent } = getLimits(req);
    const isNew = !rows.some((existing) => existing.slot === slot);
    if (isNew && rows.length >= maxPerAgent) throw new SecretRefusal('too_many_keys');
    const value = await sealAgentSecret(values, req.config?.credentials?.writeFormat);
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
    const names = await db.getUserNames([setBy]);
    return res.status(200).json(toStatus({ req, agent, slot, row, names }));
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
    return res.status(200).json(toStatus({ req, agent, slot, names: new Map() }));
  });

  return { list, save, remove };
}
