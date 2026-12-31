import type { AttachmentDeps } from './attachments';
import type { WorkspaceDeps } from './workspace';
import { createAttachmentReader } from './attachments';
import { createWorkspaceReader } from './workspace';

export type * from './types';

/** What copies files that already exist into an artifact, so that no model has to write them out. */
export interface ArtifactImporter {
  readAttachments: ReturnType<typeof createAttachmentReader>;
  readWorkspace: ReturnType<typeof createWorkspaceReader>;
}

export const createArtifactImporter = (deps: AttachmentDeps & WorkspaceDeps): ArtifactImporter => ({
  readAttachments: createAttachmentReader(deps),
  readWorkspace: createWorkspaceReader(deps),
});
