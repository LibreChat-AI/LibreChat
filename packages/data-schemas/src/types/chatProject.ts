import type { Document, Types } from 'mongoose';

/** A file a project refers to, named with the person whose library it is in: `file_id` is not
 *  unique on its own. */
export interface ProjectFileRef {
  file_id: string;
  user: string;
}

export interface IChatProject {
  _id?: Types.ObjectId;
  name: string;
  description?: string;
  instructions?: string;
  /** Who last changed the instructions, and when. */
  instructionsBy?: string;
  instructionsAt?: Date;
  contextRevision?: number;
  file_ids?: string[];
  /** Who added a file, for those that are not the owner's. An entry counts only while its id is in
   *  `file_ids`; read both through `projectFileRefs`. */
  contributed?: ProjectFileRef[];
  hasInstructions?: boolean;
  fileCount?: number;
  user: string;
  conversationCount: number;
  lastConversationAt?: Date | null;
  lastConversationId?: string | null;
  /** Soonest `expiredAt` among the owner's visible chats, or `null` when none expire. */
  nextConversationExpiryAt?: Date | null;
  /** Set when its deletion starts, after which it can no longer be handed over. */
  deletionStartedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  /** Per-user occupancy slot under `projects.maxProjectsPerUser`; absent when created uncapped. */
  slot?: number;
}

export interface IChatProjectDocument extends Omit<IChatProject, '_id'>, Document {}
