import type { Model } from 'mongoose';
import type {
  IAgentSecret,
  CodingSecrets,
  AgentSecretKey,
  IOwnAgentSecret,
  ToolSecret,
  AgentSecretRecord,
  OwnAgentSecretKey,
  AgentSecretSettings,
  AgentSecretFieldUse,
  OwnAgentSecretRecord,
  SaveAgentSecretInput,
  ChangeAgentSecretInput,
} from '~/types/agentSecret';
import type { IAgent } from '~/types/agent';

export interface AgentSecretMethods {
  /** Adds a secret, or answers `null` where the agent has one of that name. */
  createAgentSecret: (input: SaveAgentSecretInput) => Promise<AgentSecretRecord | null>;
  /** Puts a new value and its settings in place of the ones saved, or `null` without such a secret. */
  replaceAgentSecret: (input: SaveAgentSecretInput) => Promise<AgentSecretRecord | null>;
  /**
   * Changes the settings of a secret. `null` where there is none, or where the change sends the value
   * to more places and the actor is not the one who saved it.
   */
  changeAgentSecret: (input: ChangeAgentSecretInput) => Promise<AgentSecretRecord | null>;
  /** The secrets of these agents, without any value. */
  listAgentSecrets: (agentIds: string[]) => Promise<AgentSecretRecord[]>;
  /** Deletes the secret with what people saved for it. With `value`, only as that value was saved. */
  deleteAgentSecret: (key: AgentSecretKey & { value?: string }) => Promise<boolean>;
  /** Stages settings without values for a new agent and returns the slots to save with it. */
  copyAgentSecrets: (
    fromAgentId: string,
    toAgentId: string,
    attached: ReadonlySet<string>,
  ) => Promise<string[]>;
  /** Removes staged settings when duplication fails. */
  deleteCopiedAgentSecrets: (agentId: string) => Promise<void>;
  /** Everything that a command of this person may use, with the encrypted values. */
  findCodingSecrets: (query: { agentId: string; userId: string }) => Promise<CodingSecrets>;
  /** The secrets that fill the fields of one tool, by field, with the encrypted values. */
  findToolSecrets: (query: { agentId: string; tool: string }) => Promise<ToolSecret[]>;
  /** The same for all secrets of the agent, also where coding tools do not use them. */
  findSecretValues: (query: { agentId: string; userId: string }) => Promise<CodingSecrets>;
  saveOwnAgentSecret: (
    input: OwnAgentSecretKey & Pick<IOwnAgentSecret, 'value' | 'hosts'>,
  ) => Promise<OwnAgentSecretRecord>;
  /** What this person saved, for one agent or for all, without any value. */
  listOwnAgentSecrets: (query: {
    userId: string;
    agentId?: string;
  }) => Promise<OwnAgentSecretRecord[]>;
  deleteOwnAgentSecret: (key: OwnAgentSecretKey & { value?: string }) => Promise<boolean>;
  /**
   * Deletes the values an account saved: its own ones, and those of agents, where the reason stays
   * for the agents' other editors.
   */
  loseAgentSecretsOfUser: (userId: string) => Promise<number>;
}

const RECORD = '-_id agentId name hosts uses note setBy setAt lost createdAt updatedAt';
const OWN_RECORD = '-_id agentId name userId hosts createdAt updatedAt';

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error != null && 'code' in error && error.code === 11000;
}

type Place = Pick<AgentSecretFieldUse, 'tool' | 'field'>;
/** That a secret fills a field, with the name of the secret. */
type Claim = AgentSecretFieldUse & { name: string };

const isSame = (a: Place, b: Place): boolean => a.tool === b.tool && a.field === b.field;

/**
 * Whether another secret was chosen for the same field later. Two chosen at the same time have the
 * same rank, and then the name decides, so that everybody who looks finds the same one.
 */
const isBeaten = (claim: Claim, claims: Claim[]): boolean =>
  claims.some((other) => {
    if (!isSame(other, claim)) return false;
    const ahead = (other.rank ?? 0) - (claim.rank ?? 0);
    return ahead > 0 || (ahead === 0 && other.name > claim.name);
  });

export function createAgentSecretMethods(mongoose: typeof import('mongoose')): AgentSecretMethods {
  const secrets = (): Model<IAgentSecret> => mongoose.models.AgentSecret;
  const own = (): Model<IOwnAgentSecret> => mongoose.models.OwnAgentSecret;
  const agents = (): Model<IAgent> => mongoose.models.Agent;

  /** Without a new revision of the agent, whose editors have not changed it. */
  const nameTools = async (agentId: string, tools: string[]): Promise<void> => {
    if (tools.length === 0) return;
    await agents().updateOne(
      { id: agentId },
      { $addToSet: { secret_tools: { $each: tools } } },
      { timestamps: false },
    );
  };

  function toClaims(rows: Pick<IAgentSecret, 'name' | 'uses'>[]): Claim[] {
    return rows.flatMap(({ name, uses }) => uses.fields?.map((use) => ({ ...use, name })) ?? []);
  }

  async function findClaims(agentId: string): Promise<Claim[]> {
    const rows = await secrets()
      .find({ agentId, 'uses.fields.0': { $exists: true } })
      .select('-_id name uses.fields')
      .lean<Pick<IAgentSecret, 'name' | 'uses'>[]>();
    return toClaims(rows);
  }

  const findUsedTools = async (agentId: string): Promise<Set<string>> =>
    new Set((await findClaims(agentId)).map(({ tool }) => tool));

  /**
   * Brings the agent's list of tools in step with its secrets after they changed. A tool that is
   * switched on is named before its secret is written, so what is missing here can only make a tool
   * refuse. The second look finds one that was switched on while its name was taken off.
   */
  async function settleTools(agentId: string): Promise<void> {
    const [used, agent] = await Promise.all([
      findUsedTools(agentId),
      agents().findOne({ id: agentId }).select('-_id secret_tools').lean<IAgent>(),
    ]);
    const named = agent?.secret_tools ?? [];
    await nameTools(
      agentId,
      [...used].filter((tool) => !named.includes(tool)),
    );
    const unused = named.filter((tool) => !used.has(tool));
    if (unused.length === 0) return;
    await agents().updateOne(
      { id: agentId },
      { $pullAll: { secret_tools: unused } },
      { timestamps: false },
    );
    const now = await findUsedTools(agentId);
    await nameTools(
      agentId,
      unused.filter((tool) => now.has(tool)),
    );
  }

  /**
   * A field has one secret, so choosing another takes it from the one before. Only a choice that a
   * later one has beaten is taken, and only as it was found: of two editors who choose at the same
   * time, neither takes away what the other one keeps. Answers what was taken.
   */
  async function releaseFields(agentId: string, fields: Place[]): Promise<Claim[]> {
    if (fields.length === 0) return [];
    const claims = await findClaims(agentId);
    const beaten = claims.filter(
      (claim) => fields.some((place) => isSame(place, claim)) && isBeaten(claim, claims),
    );
    await Promise.all(
      beaten.map(({ name, tool, field, rank }) =>
        secrets().updateOne(
          { agentId, name },
          { $pull: { 'uses.fields': { tool, field, rank: rank ?? null } } },
        ),
      ),
    );
    return beaten;
  }

  /** Writes a secret between naming its tools and settling the list. */
  async function withTools<T extends Pick<IAgentSecret, 'uses'>>(
    { agentId, name, uses }: AgentSecretKey & Pick<IAgentSecret, 'uses'>,
    write: (uses: IAgentSecret['uses']) => Promise<T | null>,
  ): Promise<T | null> {
    const { fields } = uses;
    if (fields == null) return write(uses);
    const [claims] = await Promise.all([
      fields.length > 0 ? findClaims(agentId) : [],
      nameTools(agentId, [...new Set(fields.map(({ tool }) => tool))]),
    ]);
    /** One that is only kept stays as old as it is, and does not come back over a later choice. */
    const ranked = fields.map((use) => {
      if (use.rank != null) return use;
      const before = claims.filter((claim) => isSame(claim, use)).map(({ rank }) => rank ?? 0);
      return { ...use, rank: Math.max(0, ...before) + 1 };
    });
    try {
      const written = await write({ ...uses, fields: ranked });
      if (written == null) return null;
      const lost = (await releaseFields(agentId, fields)).filter((claim) => claim.name === name);
      const kept = written.uses.fields?.filter((use) => !lost.some((claim) => isSame(claim, use)));
      return { ...written, uses: { ...written.uses, fields: kept } };
    } finally {
      await settleTools(agentId);
    }
  }

  const settings = ({ hosts, uses, note }: AgentSecretSettings) => ({
    $set: { hosts, uses, ...(note && { note }) },
    ...(!note && { $unset: { note: 1 as const } }),
  });

  async function createAgentSecret(input: SaveAgentSecretInput): Promise<AgentSecretRecord | null> {
    const { note, ...row } = input;
    try {
      const created = await withTools(input, async (uses) => {
        const stored = { ...row, uses, ...(note && { note }), setAt: new Date() };
        return (await secrets().create(stored)).toObject();
      });
      if (created == null) return null;
      const { agentId, name, hosts, uses, setBy, setAt, createdAt, updatedAt } = created;
      return {
        agentId,
        name,
        hosts,
        uses,
        setBy,
        setAt,
        createdAt,
        updatedAt,
        ...(note && { note }),
      };
    } catch (error) {
      if (isDuplicateKeyError(error)) return null;
      throw error;
    }
  }

  async function replaceAgentSecret(
    input: SaveAgentSecretInput,
  ): Promise<AgentSecretRecord | null> {
    const { agentId, name, value, setBy } = input;
    return withTools(input, (uses) => {
      const { $set, $unset } = settings({ ...input, uses });
      return secrets()
        .findOneAndUpdate(
          { agentId, name },
          { $set: { ...$set, value, setBy, setAt: new Date() }, $unset: { ...$unset, lost: 1 } },
          { returnDocument: 'after', projection: RECORD },
        )
        .lean<AgentSecretRecord>();
    });
  }

  async function changeAgentSecret(
    input: ChangeAgentSecretInput,
  ): Promise<AgentSecretRecord | null> {
    const { agentId, name, actor, hosts, uses } = input;
    /** Both are checked with the write, so that a change made in between is not overlooked. */
    const narrower = {
      ...(hosts.length > 0 && { hosts: { $all: hosts } }),
      ...(uses.coding && { 'uses.coding': true }),
      ...(uses.fields?.length && {
        $and: uses.fields.map(({ tool, field, target }) => ({
          'uses.fields': { $elemMatch: { tool, field, target: target ?? null } },
        })),
      }),
    };
    return withTools(input, (ranked) =>
      secrets()
        .findOneAndUpdate(
          { agentId, name, $or: [{ setBy: actor }, narrower] },
          settings({ ...input, uses: ranked }),
          { returnDocument: 'after', projection: RECORD },
        )
        .lean<AgentSecretRecord>(),
    );
  }

  async function listAgentSecrets(agentIds: string[]): Promise<AgentSecretRecord[]> {
    if (agentIds.length === 0) return [];
    return secrets()
      .find({ agentId: { $in: agentIds } })
      .select(RECORD)
      .sort({ agentId: 1, name: 1 })
      .lean<AgentSecretRecord[]>();
  }

  async function deleteAgentSecret({
    agentId,
    name,
    value,
  }: AgentSecretKey & { value?: string }): Promise<boolean> {
    const { deletedCount } = await secrets().deleteOne({
      agentId,
      name,
      ...(value != null && { value }),
    });
    if (deletedCount > 0) {
      await Promise.all([own().deleteMany({ agentId, name }), settleTools(agentId)]);
    }
    return deletedCount > 0;
  }

  async function copyAgentSecrets(
    fromAgentId: string,
    toAgentId: string,
    attached: ReadonlySet<string>,
  ): Promise<string[]> {
    const rows = await listAgentSecrets([fromAgentId]);
    /** A concurrent save can still be releasing an older claim on the same field. */
    const claims = toClaims(rows);
    const copies = rows.flatMap(({ name, hosts, uses, note }) => {
      const fields = uses.fields?.filter(
        (use) => attached.has(use.tool) && !isBeaten({ ...use, name }, claims),
      );
      if (uses.fields?.length && !fields?.length && !uses.coding) return [];
      return [{ agentId: toAgentId, name, hosts, uses: { coding: uses.coding, fields }, note }];
    });
    if (!copies.length) return [];
    const saved = await secrets().insertMany(copies);
    return [...new Set(saved.flatMap(({ uses }) => uses.fields?.map(({ tool }) => tool) ?? []))];
  }

  async function deleteCopiedAgentSecrets(agentId: string): Promise<void> {
    await secrets().deleteMany({ agentId, value: { $exists: false } });
  }

  async function findToolSecrets({
    agentId,
    tool,
  }: {
    agentId: string;
    tool: string;
  }): Promise<ToolSecret[]> {
    const rows = await secrets()
      .find({ agentId, 'uses.fields.tool': tool })
      .select('-_id name lost uses.fields +value')
      .sort({ name: 1 })
      .lean<Pick<IAgentSecret, 'name' | 'lost' | 'uses' | 'value'>[]>();
    const claims = rows.flatMap(({ name, value, lost, uses }) =>
      (uses.fields ?? [])
        .filter((use) => use.tool === tool)
        .map((use) => ({ ...use, name, value, lost })),
    );
    /** The other one is about to be taken away by the save that found it. */
    return claims
      .filter((claim) => !isBeaten(claim, claims))
      .map(({ name, value, lost, field, target }) => ({ name, value, lost, field, target }));
  }

  async function findValues(
    { agentId, userId }: { agentId: string; userId: string },
    uses: { 'uses.coding'?: true } = {},
  ): Promise<CodingSecrets> {
    const [rows, values] = await Promise.all([
      secrets()
        .find({ agentId, ...uses })
        .select('-_id name hosts setBy lost +value')
        .sort({ name: 1 })
        .lean<CodingSecrets['secrets']>(),
      own().find({ userId, agentId }).select('-_id name hosts +value').lean<CodingSecrets['own']>(),
    ]);
    return { secrets: rows, own: values };
  }

  async function saveOwnAgentSecret({
    agentId,
    name,
    userId,
    value,
    hosts,
  }: OwnAgentSecretKey & Pick<IOwnAgentSecret, 'value' | 'hosts'>): Promise<OwnAgentSecretRecord> {
    const write = () =>
      own()
        .findOneAndUpdate(
          { userId, agentId, name },
          { $set: { value, hosts } },
          { returnDocument: 'after', upsert: true, projection: OWN_RECORD },
        )
        .lean<OwnAgentSecretRecord>()
        .orFail();
    try {
      return await write();
    } catch (error) {
      /** Two first saves can both insert. The one that lost replaces the row that is there now. */
      if (!isDuplicateKeyError(error)) throw error;
      return write();
    }
  }

  async function listOwnAgentSecrets(query: {
    userId: string;
    agentId?: string;
  }): Promise<OwnAgentSecretRecord[]> {
    const { userId, agentId } = query;
    return own()
      .find({ userId, ...(agentId != null && { agentId }) })
      .select(OWN_RECORD)
      .sort({ agentId: 1, name: 1 })
      .lean<OwnAgentSecretRecord[]>();
  }

  async function deleteOwnAgentSecret({
    agentId,
    name,
    userId,
    value,
  }: OwnAgentSecretKey & { value?: string }): Promise<boolean> {
    const { deletedCount } = await own().deleteOne({
      userId,
      agentId,
      name,
      ...(value != null && { value }),
    });
    return deletedCount > 0;
  }

  async function loseAgentSecretsOfUser(userId: string): Promise<number> {
    const [{ modifiedCount }] = await Promise.all([
      secrets().updateMany(
        { setBy: userId },
        { $set: { lost: 'account_deleted' }, $unset: { value: 1, setBy: 1, setAt: 1 } },
      ),
      own().deleteMany({ userId }),
    ]);
    return modifiedCount;
  }

  return {
    createAgentSecret,
    replaceAgentSecret,
    changeAgentSecret,
    listAgentSecrets,
    deleteAgentSecret,
    copyAgentSecrets,
    deleteCopiedAgentSecrets,
    findSecretValues: (query) => findValues(query),
    findCodingSecrets: (query) => findValues(query, { 'uses.coding': true }),
    findToolSecrets,
    saveOwnAgentSecret,
    listOwnAgentSecrets,
    deleteOwnAgentSecret,
    loseAgentSecretsOfUser,
  };
}
