import type { CredentialsSetting } from '../credentials';
import { shouldSignImageTool } from '../credentials';

/** A symbol, so it never appears when an artifact is serialized. */
const EDIT_SOURCE: unique symbol = Symbol('imageEditSource');

/** The image an area edit was made from. */
export interface EditSource {
  file_id: string;
  /** Its stored bytes, kept only when the result will be signed. */
  image?: Buffer;
}

type EditedArtifact = object & { [EDIT_SOURCE]?: EditSource };

/** Keeps the source with a tool's artifact, so the saved result records what it was edited from. */
export function attachEditSource<T extends object>(
  artifact: T,
  { file_id, image }: EditSource,
  context: { toolName: string; setting?: CredentialsSetting },
): T {
  const signs = shouldSignImageTool(context.toolName, context.setting);
  const source: EditSource = signs && image ? { file_id, image } : { file_id };
  return Object.assign(artifact, { [EDIT_SOURCE]: source });
}

export function getEditSource(artifact?: EditedArtifact | null): EditSource | undefined {
  return artifact?.[EDIT_SOURCE];
}
