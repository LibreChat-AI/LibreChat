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
  /** The tools that the page of this version may call: server and tool. */
  live?: [server: string, tool: string][];
};

/** One version of an artifact. */
export type ArtifactVersionRef = { artifactId: string; version: number };

/** Begins the result of a call whose artifact was not shared with the chat it is seen in. */
const LOCKED = '{"shared":false';
/** And of one whose artifact was. */
const INCLUDED = '{"shared":true';

/** How a locked call ended, if not as intended. `stopped` is one that gave no answer at all. */
export type ArtifactOutcome = 'failed' | 'unknown' | 'stopped';

/** For the agent in a copy of the chat, which would otherwise guess what its own call did. */
const OUTCOME_NOTES: Readonly<Record<ArtifactOutcome | 'done', string>> = {
  done: 'This call worked when it ran, in the original chat, and earlier replies about it are true. Do not say that nothing was saved.',
  failed: 'This call failed when it ran, in the original chat, and changed nothing.',
  unknown:
    'This call ended with an error when it ran, in the original chat. Whether it changed anything is not known.',
  stopped:
    'This call was stopped before it answered, in the original chat. Whether it changed anything is not known.',
};
const COPY_NOTE =
  'This chat is a copy, and what the call sent and returned was removed from it, because sharing a chat does not share its artifacts. The person may have no access to this artifact.';

/** The start of a result, which is all that a shortened output is sure to hold. */
const RESULT =
  /^\{(?:(?:"shared":true,)?"artifact_id":"([\w-]+)"|"shared":false),"version":(\d+),(?:"live_version":\d+,)?"kind":"(html|react|document|diagram)","title":"((?:[^"\\\n]|\\.)*)(?:"(?:,"problems":(\d+))?(?:,"live":(\[(?:\["(?:[^"\\]|\\.)*","(?:[^"\\]|\\.)*"\],?)+\]))?)?/;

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

/** The pattern has let only pairs of texts through. */
function readTools(text: string): ArtifactResult['live'] {
  try {
    const pairs: ArtifactResult['live'] = JSON.parse(text);
    return pairs;
  } catch {
    return undefined;
  }
}

/** The artifact that an output says was published or read, or nothing when there is none. */
export function parseArtifactResult(output: string | null | undefined): ArtifactResult | undefined {
  const [, artifactId, version, kind, title, problems, live] = output?.match(RESULT) ?? [];
  if (version === undefined || !isKind(kind)) {
    return undefined;
  }
  return {
    ...(artifactId !== undefined && { artifactId }),
    version: Number(version),
    kind,
    title: unquote(title),
    ...(problems !== undefined && { problems: Number(problems) }),
    ...(live !== undefined && { live: readTools(live) }),
  };
}

/** What every tool begins with that did what it was meant to. */
const DONE = /^\{"artifact(?:_id|s)":/;
const REFUSED = /^\{"saved":false,/;
/** Every error of a tool but the one that says that the server failed, perhaps after saving. */
const FAILED = /^\{"error":\{"code":"(?!unavailable")/;
const LOCKED_OUTCOME = /^\{"shared":false,"outcome":"(failed|unknown|stopped)"/;

const isOutcome = (value: string | undefined): value is ArtifactOutcome =>
  value === 'failed' || value === 'unknown' || value === 'stopped';

/** How the call of a locked result ended, or nothing when it did what it was meant to. */
export function parseLockedOutcome(output: string | null | undefined): ArtifactOutcome | undefined {
  const outcome = output?.match(LOCKED_OUTCOME)?.[1];
  return isOutcome(outcome) ? outcome : undefined;
}

function outcomeOf(output: unknown): ArtifactOutcome | undefined {
  if (typeof output !== 'string' || output === '') {
    return 'stopped';
  }
  if (isArtifactLocked(output)) {
    return parseLockedOutcome(output);
  }
  if (REFUSED.test(output) || FAILED.test(output)) {
    return 'failed';
  }
  return DONE.test(output) ? undefined : 'unknown';
}

export const isArtifactLocked = (output: string | null | undefined): boolean =>
  output?.startsWith(LOCKED) === true;

/**
 * The result as someone may see it who has the chat and not the artifact. It is written anew from
 * the three things they may know, one of a few words for how the call ended, and a fixed note. So
 * whatever else a result holds, now or later, stays out of it.
 */
export function lockArtifactResult(output: unknown): string {
  const found = typeof output === 'string' ? parseArtifactResult(output) : undefined;
  const outcome = outcomeOf(output);
  return JSON.stringify({
    shared: false,
    ...(outcome && { outcome }),
    ...(found && { version: found.version, kind: found.kind, title: found.title }),
    note: `${OUTCOME_NOTES[outcome ?? 'done']} ${COPY_NOTE}`,
  });
}

/** The calls that a chat draws a row for, with which the reader opens the version. */
const ROW_TOOLS: ReadonlySet<unknown> = new Set([CREATE_ARTIFACT, UPDATE_ARTIFACT, READ_ARTIFACT]);

/** The version that a call leaves in a chat to be opened. */
export function artifactShownBy(
  toolName: unknown,
  output: unknown,
): (ArtifactResult & ArtifactVersionRef) | undefined {
  const found =
    ROW_TOOLS.has(toolName) && typeof output === 'string' ? parseArtifactResult(output) : undefined;
  return found?.artifactId === undefined ? undefined : { ...found, artifactId: found.artifactId };
}

export const isArtifactIncluded = (output: string | null | undefined): boolean =>
  output?.startsWith(INCLUDED) === true;

/**
 * The result as readers of a shared chat see it when this version was shared with the chat. It
 * names what they may open and is written anew, so whatever else the result holds stays out.
 */
export const includeArtifactResult = ({
  artifactId,
  version,
  kind,
  title,
}: ArtifactResult & ArtifactVersionRef): string =>
  JSON.stringify({ shared: true, artifact_id: artifactId, version, kind, title });

/** Pixels. What a kept note says of how far the page was scrolled is no finer than this. */
export const ARTIFACT_NOTE_STEP = 8;
/** Pixels. Further down a page no note can be kept. */
export const ARTIFACT_NOTE_DEPTH: number = 4_095 * ARTIFACT_NOTE_STEP;
