import type { Document, Types } from 'mongoose';

/** Most projects one user keeps by default; creating another past this answers `limit`. */
export const CLIP_PROJECT_MAX_PER_USER = 20;
/** Days a project is kept after its last save, by default. */
export const CLIP_PROJECT_TTL_DAYS = 30;

/** The two project rules, set by `clipTools.wizard.projects`; the defaults above apply when absent. */
export interface ClipProjectLimits {
  maxPerUser: number;
  retentionDays: number;
}

export type ClipProjectPartStatus = 'empty' | 'drafted' | 'rendering' | 'done' | 'failed';

/** One clip of a project: its outline, the storyboard once written, and where its render stands. */
export interface ClipProjectPart {
  index: number;
  title?: string;
  /** What the clip covers (series plans); the storyboard is written from it */
  outline?: string;
  storyboard?: Record<string, unknown>;
  status: ClipProjectPartStatus;
  jobId?: string;
  fileId?: string;
}

interface ClipProjectFields {
  title: string;
  /** The topic, or the user's own script when `mode` is `script` */
  source: string;
  mode: 'topic' | 'script';
  /** Settings shared by every part (aspect ratio, voice, music, images, model) */
  settings: Record<string, unknown>;
  /** What the earlier parts told, so the next part continues instead of repeating */
  continuity: string;
  parts: ClipProjectPart[];
  /** Counts saves; a save made from an older version is refused */
  version: number;
  expiresAt: Date;
}

export interface IClipProject extends Document, ClipProjectFields {
  user: Types.ObjectId;
  tenantId?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** A project as plain data with a string id. */
export interface ClipProjectRecord extends ClipProjectFields {
  id: string;
  user: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type ClipProjectCreateData = Pick<
  ClipProjectRecord,
  'title' | 'source' | 'mode' | 'settings' | 'parts'
> &
  Partial<Pick<ClipProjectRecord, 'continuity'>>;

/** What an autosave may change; one part's storyboard at a time, never its render state. */
export interface ClipProjectPatch {
  title?: string;
  source?: string;
  settings?: Record<string, unknown>;
  part?: { index: number; storyboard: Record<string, unknown>; title?: string };
}

export type ClipProjectSaveResult =
  | { ok: true; project: ClipProjectRecord }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'conflict'; project: ClipProjectRecord };

export type ClipProjectCreateResult =
  | { ok: true; project: ClipProjectRecord }
  | { ok: false; reason: 'limit' };

/** What a render or a draft records on a part; the project version is not bumped. */
export interface ClipProjectPartUpdate {
  status?: ClipProjectPartStatus;
  jobId?: string;
  fileId?: string;
  storyboard?: Record<string, unknown>;
  title?: string;
  outline?: string;
}
