import type { Types, Document } from 'mongoose';

// Base memory interfaces
export interface IMemoryEntry extends Document {
  userId: Types.ObjectId;
  key: string;
  value: string;
  /** Agent partition; null/absent = shared personal pool */
  agentId?: string;
  tokenCount?: number;
  updated_at?: Date;
  tenantId?: string;
}

export interface IMemoryEntryLean {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  key: string;
  value: string;
  agentId?: string;
  tokenCount?: number;
  updated_at?: Date;
  __v?: number;
}

/** What is left to do after a memory of a person was changed or deleted. */
export interface IMemoryErasure {
  /** The person. */
  _id: string;
  /** What was read before this time may hold text that is gone. */
  until: Date;
  /** Set while chats may still keep such text. */
  since?: Date;
  /** When the last cleaning began. */
  at?: Date;
}

// Method parameter interfaces
export interface SetMemoryParams {
  userId: string | Types.ObjectId;
  key: string;
  value: string;
  tokenCount?: number;
  /** Agent partition; omit for the shared personal pool */
  agentId?: string;
  /** Set for a run, which may change memories often: chats are then cleaned at most once a minute. */
  bundled?: boolean;
}

export type DeleteMemoryParams = Pick<SetMemoryParams, 'userId' | 'key' | 'agentId' | 'bundled'>;

export interface MemoryByIdParams {
  userId: string | Types.ObjectId;
  id: string;
  agentId?: string;
}

export interface SetMemoryByIdParams extends MemoryByIdParams {
  /** Omit to preserve the existing key. */
  key?: string;
  value: string;
  tokenCount?: number;
}

export interface GetUserMemoriesParams {
  userId: string | Types.ObjectId;
  agentId?: string;
}

export interface GetFormattedMemoriesParams {
  userId: string | Types.ObjectId;
  agentId?: string;
}

// Result interfaces
export interface MemoryResult {
  ok: boolean;
}

export interface SetMemoryByIdResult extends MemoryResult {
  conflict?: boolean;
  memory?: IMemoryEntryLean;
}

/** A failed read is not an empty memory partition. Consumers can suppress
 *  memory guidance and writes without changing the shape of successful reads. */
export type FormattedMemoriesResult =
  | {
      withKeys: string;
      withoutKeys: string;
      /** When the read began; only set when there are memories. */
      readAt?: Date;
      totalTokens?: number;
      tokenCountsByKey?: Map<string, number>;
      readFailed?: false;
    }
  | {
      withKeys: undefined;
      withoutKeys: undefined;
      readAt?: undefined;
      totalTokens?: number;
      tokenCountsByKey?: Map<string, number>;
      readFailed: true;
    };
