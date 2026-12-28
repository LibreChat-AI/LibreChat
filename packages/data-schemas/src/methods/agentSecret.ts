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
  /** Gives a copy of an agent the same secrets without their values. */
  copyAgentSecrets: (fromAgentId: string, toAgentId: string) => Promise<number>;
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

  async function findUsedTools(agentId: string): Promise<Set<string>> {
    const rows = await secrets()
      .find({ agentId, 'uses.fields.0': { $exists: true } })
      .select('-_id uses.fields')
      .lean<Pick<IAgentSecret, 'uses'>[]>();
    return new Set(rows.flatMap(({ uses }) => uses.fields?.map(({ tool }) => tool) ?? []));
  }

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

  /** A field has one secret, so choosing another takes it from the one before. */
  async function releaseFields(
    { agentId, name }: AgentSecretKey,
    fields: AgentSecretFieldUse[],
  ): Promise<void> {
    if (fields.length === 0) return;
    const chosen = fields.map(({ tool, field }) => ({ tool, field }));
    await secrets().updateMany(
      {
        agentId,
        name: { $ne: name },
        $or: chosen.map((use) => ({ 'uses.fields': { $elemMatch: use } })),
      },
      { $pull: { 'uses.fields': { $or: chosen } } },
    );
  }

  /** Writes a secret between naming its tools and settling the list. */
  async function withTools<T>(
    { agentId, name, uses: { fields } }: AgentSecretKey & Pick<IAgentSecret, 'uses'>,
    write: () => Promise<T | null>,
  ): Promise<T | null> {
    if (fields == null) return write();
    await nameTools(agentId, [...new Set(fields.map(({ tool }) => tool))]);
    try {
      const written = await write();
      if (written != null) await releaseFields({ agentId, name }, fields);
      return written;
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
      const created = await withTools(input, () =>
        secrets().create({ ...row, ...(note && { note }), setAt: new Date() }),
      );
      if (created == null) return null;
      const { agentId, name, hosts, uses, setBy, setAt, createdAt, updatedAt } = created.toObject();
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
    const { $set, $unset } = settings(input);
    return withTools(input, () =>
      secrets()
        .findOneAndUpdate(
          { agentId, name },
          { $set: { ...$set, value, setBy, setAt: new Date() }, $unset: { ...$unset, lost: 1 } },
          { returnDocument: 'after', projection: RECORD },
        )
        .lean<AgentSecretRecord>(),
    );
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
    return withTools(input, () =>
      secrets()
        .findOneAndUpdate({ agentId, name, $or: [{ setBy: actor }, narrower] }, settings(input), {
          returnDocument: 'after',
          projection: RECORD,
        })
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

  async function copyAgentSecrets(fromAgentId: string, toAgentId: string): Promise<number> {
    const rows = await listAgentSecrets([fromAgentId]);
    if (rows.length === 0) return 0;
    const copies = await secrets().insertMany(
      rows.map(({ name, hosts, uses, note }) => ({
        agentId: toAgentId,
        name,
        hosts,
        uses,
        ...(note && { note }),
      })),
    );
    await settleTools(toAgentId);
    return copies.length;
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
    return rows.flatMap(({ name, value, lost, uses }) =>
      (uses.fields ?? [])
        .filter((use) => use.tool === tool)
        .map(({ field, target }) => ({ name, value, lost, field, target })),
    );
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
    findSecretValues: (query) => findValues(query),
    findCodingSecrets: (query) => findValues(query, { 'uses.coding': true }),
    findToolSecrets,
    saveOwnAgentSecret,
    listOwnAgentSecrets,
    deleteOwnAgentSecret,
    loseAgentSecretsOfUser,
  };
}
