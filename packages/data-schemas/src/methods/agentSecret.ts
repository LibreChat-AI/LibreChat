import type { Model } from 'mongoose';
import type {
  IAgentSecret,
  AgentSecretKey,
  AgentSecretRecord,
  SaveAgentSecretInput,
} from '~/types/agentSecret';

export interface AgentSecretMethods {
  /** Stores a slot's whole key in place of the one before it. */
  saveAgentSecret: (input: SaveAgentSecretInput) => Promise<AgentSecretRecord>;
  /** The encrypted key of a slot, or `null` where none is saved. */
  findAgentSecretValue: (key: AgentSecretKey) => Promise<string | null>;
  /** What is saved for an agent, without any value. */
  listAgentSecrets: (agentId: string) => Promise<AgentSecretRecord[]>;
  /** Whether there was a row to delete. With `value`, only the key that was saved as that value. */
  deleteAgentSecret: (key: AgentSecretKey & { value?: string }) => Promise<boolean>;
  /** Deletes every key that this account saved, and notes why for the agents' other editors. */
  loseAgentSecretsOfUser: (userId: string) => Promise<number>;
}

const RECORD = '-_id agentId slot fields setBy lost createdAt updatedAt';

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error != null && 'code' in error && error.code === 11000;
}

export function createAgentSecretMethods(mongoose: typeof import('mongoose')): AgentSecretMethods {
  const model = (): Model<IAgentSecret> => mongoose.models.AgentSecret;

  async function saveAgentSecret(input: SaveAgentSecretInput): Promise<AgentSecretRecord> {
    const { agentId, slot, fields, value, setBy } = input;
    const write = () =>
      model()
        .findOneAndUpdate(
          { agentId, slot },
          { $set: { fields, value, setBy }, $unset: { lost: 1 } },
          { returnDocument: 'after', upsert: true, projection: RECORD },
        )
        .lean<AgentSecretRecord>()
        .orFail();
    try {
      return await write();
    } catch (error) {
      /** Two first saves can both insert. The one that lost replaces the row that is there now. */
      if (!isDuplicateKeyError(error)) throw error;
      return write();
    }
  }

  async function findAgentSecretValue({ agentId, slot }: AgentSecretKey): Promise<string | null> {
    const row = await model()
      .findOne({ agentId, slot })
      .select('+value')
      .lean<Pick<IAgentSecret, 'value'>>();
    return row?.value ?? null;
  }

  async function listAgentSecrets(agentId: string): Promise<AgentSecretRecord[]> {
    return model().find({ agentId }).select(RECORD).sort({ slot: 1 }).lean<AgentSecretRecord[]>();
  }

  async function deleteAgentSecret({
    agentId,
    slot,
    value,
  }: AgentSecretKey & { value?: string }): Promise<boolean> {
    const { deletedCount } = await model().deleteOne({
      agentId,
      slot,
      ...(value != null && { value }),
    });
    return deletedCount > 0;
  }

  async function loseAgentSecretsOfUser(userId: string): Promise<number> {
    const { modifiedCount } = await model().updateMany(
      { setBy: userId },
      { $set: { lost: 'account_deleted', fields: [] }, $unset: { value: 1, setBy: 1 } },
    );
    return modifiedCount;
  }

  return {
    saveAgentSecret,
    findAgentSecretValue,
    listAgentSecrets,
    deleteAgentSecret,
    loseAgentSecretsOfUser,
  };
}
