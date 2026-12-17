import type { TArtifactKind } from './types/exhibits';

/** The tools with which an agent works on standalone artifacts. */
export const CREATE_ARTIFACT = 'create_artifact';
export const UPDATE_ARTIFACT = 'update_artifact';
export const READ_ARTIFACT = 'read_artifact';
export const LIST_ARTIFACTS = 'list_artifacts';
export const INSPECT_ARTIFACT = 'inspect_artifact';
export const ARTIFACT_GUIDE = 'artifact_guide';

/** Calls that hold an artifact's files or name other artifacts. The guide says the same to all. */
const CONTENT_TOOLS: ReadonlySet<unknown> = new Set([
  CREATE_ARTIFACT,
  UPDATE_ARTIFACT,
  READ_ARTIFACT,
  LIST_ARTIFACTS,
  INSPECT_ARTIFACT,
]);

export const holdsArtifactContent = (toolName: unknown): boolean => CONTENT_TOOLS.has(toolName);

/** What the result of an artifact tool says about the one artifact it is about. */
export type ArtifactResult = {
  /** Missing in a shared chat, where the artifact itself is not shared. */
  artifactId?: string;
  version: number;
  kind: TArtifactKind;
  title: string;
  /** How many problems were found when the version was displayed to the person. */
  problems?: number;
};

/** Begins the result of a call whose artifact was not shared with the chat it is seen in. */
const LOCKED = '{"shared":false';

/** For the agent in a copy of the chat, which would take its own call for one that did nothing. */
const LOCKED_NOTE =
  'This call worked when it ran, in the original chat, and earlier replies about it are true. This chat is a copy, and what the call sent and returned was removed from it, because sharing a chat does not share its artifacts. The person may have no access to this artifact. Do not say that nothing was saved.';

/** The start of a result, which is all that a shortened output is sure to hold. */
const RESULT =
  /^\{(?:"artifact_id":"([\w-]+)"|"shared":false),"version":(\d+),(?:"live_version":\d+,)?"kind":"(html|react|document|diagram)","title":"((?:[^"\\\n]|\\.)*)(?:","problems":(\d+))?/;

const isKind = (value: string): value is TArtifactKind =>
  value === 'html' || value === 'react' || value === 'document' || value === 'diagram';

function unquote(text: string): string {
  try {
    const value: unknown = JSON.parse(`"${text}"`);
    return typeof value === 'string' ? value : text;
  } catch {
    return text;
  }
}

/** The artifact that an output says was published or read, or nothing when there is none. */
export function parseArtifactResult(output: string | null | undefined): ArtifactResult | undefined {
  const [, artifactId, version, kind, title, problems] = output?.match(RESULT) ?? [];
  if (version === undefined || !isKind(kind)) {
    return undefined;
  }
  return {
    ...(artifactId !== undefined && { artifactId }),
    version: Number(version),
    kind,
    title: unquote(title),
    ...(problems !== undefined && { problems: Number(problems) }),
  };
}

export const isArtifactLocked = (output: string | null | undefined): boolean =>
  output?.startsWith(LOCKED) === true;

/**
 * The result as someone may see it who has the chat and not the artifact. It is written anew from
 * the three things they may know and a fixed note, so whatever else a result holds, now or later, stays out of it.
 */
export function lockArtifactResult(output: unknown): string {
  const found = typeof output === 'string' ? parseArtifactResult(output) : undefined;
  return JSON.stringify({
    shared: false,
    ...(found && { version: found.version, kind: found.kind, title: found.title }),
    note: LOCKED_NOTE,
  });
}
