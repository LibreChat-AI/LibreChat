import { exhibitsConfigSchema } from 'librechat-data-provider';
import type { ImportBudget, ImportedFile, ImportFault } from '../import/types';
import type { ArtifactToolDeps, ArtifactToolRun } from './run';
import type { AttachmentArgs, WorkspaceArgs } from './schema';
import type { ToolError } from './format';
import { limitsOf, settingsOf } from '../service';

interface CopyArgs {
  from_attachments?: AttachmentArgs;
  from_workspace?: WorkspaceArgs;
}

type Copied = { ok: true; files: ImportedFile[] } | { ok: false; error: ToolError };

export const countCopies = ({ from_attachments = [], from_workspace = [] }: CopyArgs): number =>
  from_attachments.length + from_workspace.length;

const fail = (faults: readonly ImportFault[]): Copied => ({
  ok: false,
  error: { code: 'import_failed', files: faults },
});

/**
 * Reads the files that a call wants to copy, last of all, when nothing else is known to keep it
 * from being saved. One file that cannot be copied keeps the whole call from being saved.
 */
export async function copyFiles(
  { importer }: Pick<ArtifactToolDeps, 'importer'>,
  { caller, scope, signal }: Pick<ArtifactToolRun, 'caller' | 'scope' | 'signal'>,
  args: CopyArgs,
): Promise<Copied> {
  const { from_attachments: attachments = [], from_workspace: workspace = [] } = args;
  const size = countCopies(args);
  if (size === 0) {
    return { ok: true, files: [] };
  }
  /** A server of an earlier release may have left a configuration without these in the cache. */
  const { maxReferences: limit, copyTimeoutMs: timeoutMs } = exhibitsConfigSchema.shape.tools.parse(
    settingsOf(caller).tools,
  );
  if (size > limit) {
    return { ok: false, error: { code: 'too_many_references', limit, size } };
  }
  const { fileSize, versionSize } = limitsOf(caller);
  const budget: ImportBudget = { fileSize, versionSize, left: versionSize };
  const sources = scope ?? { sentFileIds: [] };

  const files: ImportedFile[] = [];
  if (attachments.length > 0) {
    const wanted = attachments.map(({ file: name, as }) => ({ name, as }));
    const read = await importer.readAttachments(caller, sources, wanted, budget, signal);
    if (!read.ok) {
      return fail(read.faults);
    }
    files.push(...read.files);
  }
  if (workspace.length > 0) {
    if (!sources.workspace) {
      return { ok: false, error: { code: 'workspace_unavailable' } };
    }
    const wanted = workspace.map(({ path: name, as }) => ({ name, as }));
    const read = await importer.readWorkspace(caller, sources.workspace, wanted, budget, {
      signal,
      timeoutMs,
    });
    if (!read.ok) {
      return read.faults
        ? fail(read.faults)
        : { ok: false, error: { code: 'workspace_unavailable' } };
    }
    files.push(...read.files);
  }
  return { ok: true, files };
}
