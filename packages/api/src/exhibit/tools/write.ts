import { isUtf8 } from 'node:buffer';
import type { TArtifactDetail, TArtifactVersion } from 'librechat-data-provider';
import type { ArtifactAudience } from '@librechat/data-schemas';
import type { ArtifactCaller, ArtifactChange, ArtifactFailed } from '../service';
import type { CreateArtifactArgs, UpdateArtifactArgs } from './schema';
import type { ArtifactToolDeps, ArtifactToolRun } from './run';
import type { CheckOptions, CheckerResult } from '../checker';
import type { UncheckedFile } from '../syntax';
import type { ToolError } from './format';
import type { DraftJob } from '../draft';
import {
  countProblems,
  describeBuildErrors,
  describeDisplay,
  describeFiles,
  formatFailure,
  listFiles,
} from './format';
import { displayWaitOf, limitsOf, settingsOf } from '../service';
import { awaitDisplay } from './display';
import { artifactUrl } from './link';
import { answer } from './run';

const KB = 1024;

/** Of each kind of problem. Often one mistake causes all of them. */
const MAX_PROBLEMS = 5;
/** More than of problems: each has a line of its own, and all of them keep a change from being saved. */
const MAX_BUILD_ERRORS = 10;

interface Written {
  change: ArtifactChange;
  audience: ArtifactAudience;
  unchecked?: UncheckedFile[];
  /** Only for an update. */
  update?: { previous_version: number; changed?: string[]; removed?: string[] };
}

/** Waits a moment for the person's client to display what has just been saved. */
function awaitChange(
  { service, logger }: ArtifactToolDeps,
  { caller, call, signal, channel }: ArtifactToolRun,
  { artifact: { artifactId, kind, title }, version: { number }, replayed }: ArtifactChange,
): ReturnType<typeof awaitDisplay> | undefined {
  const wait = displayWaitOf(caller);
  /** Without a client there is nothing to wait for, and the result says that nobody is there. */
  return wait === 0 && channel
    ? undefined
    : awaitDisplay({
        wait,
        logger,
        signal,
        channel,
        isKnown: replayed === true,
        artifact: {
          artifactId,
          kind,
          title,
          version: number,
          tool_call_id: call.origin.toolCallId,
          message_id: call.origin.messageId,
        },
        find: (ask) => service.findReport(caller, artifactId, number, ask),
      });
}

async function formatWritten(
  deps: ArtifactToolDeps,
  run: ArtifactToolRun,
  { change, audience, unchecked = [], update }: Written,
): Promise<string> {
  const { artifact, version, replayed } = change;
  const found = await awaitChange(deps, run, change);
  const problems = countProblems(found);
  const url = artifactUrl(deps.appUrl, artifact.artifactId, version.number);
  return JSON.stringify({
    artifact_id: artifact.artifactId,
    version: version.number,
    kind: artifact.kind,
    title: artifact.title,
    /** Near the start, which is what the chat gets of a long result. It marks the card. */
    ...(problems !== undefined && { problems }),
    ...(url && { url }),
    entry: version.entry,
    ...listFiles(describeFiles(version)),
    ...update,
    shared_with: audience,
    ...(replayed && { replayed }),
    ...(unchecked.length > 0 && { unchecked }),
    render: describeDisplay(found, version.number, MAX_PROBLEMS),
  });
}

/** Refuses what was written out in the call itself when it is more than one call may carry. */
function measure(caller: ArtifactCaller, texts: readonly string[]): ToolError | undefined {
  const limit = settingsOf(caller).tools.inlineLimit * KB;
  const size = texts.reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0);
  return size > limit ? { code: 'content_too_large', limit, size } : undefined;
}

/**
 * Checks what the call would write. The check helps the model and protects nobody: a page is kept
 * apart by the frame that shows it. So whole files are saved also when there is no verdict, and
 * marked. Edits are applied by the same process, so without it there is nothing to save. What is
 * built is checked by that, so only edits need the process then.
 */
async function check(
  checker: ArtifactToolDeps['checker'],
  job: DraftJob,
  options: CheckOptions,
): Promise<CheckerResult> {
  if (job.isBuilt && job.edits.length === 0) {
    return { ok: true, files: job.files, unchecked: [] };
  }
  const draft = await checker.run(job, options);
  const hasNoVerdict =
    !draft.ok && (draft.error.code === 'busy' || draft.error.code === 'check_failed');
  return hasNoVerdict && job.edits.length === 0
    ? {
        ok: true,
        files: job.files,
        unchecked: job.files.map(({ path }) => ({ path, reason: 'no_verdict' })),
      }
    : draft;
}

/** The first path that the call names more than once. Several edits of one file are one change. */
function findRepeated(...groups: (readonly string[])[]): ToolError | undefined {
  const seen = new Set<string>();
  for (const path of groups.flat()) {
    if (seen.has(path)) {
      return { code: 'path_conflict', path };
    }
    seen.add(path);
  }
  return undefined;
}

/** Paths whose content differs between two versions. */
function changedPaths(before: TArtifactVersion, after: TArtifactVersion): string[] {
  const hashes = new Map(before.files.map(({ path, sha256 }) => [path, sha256]));
  const changed: string[] = [];
  for (const { path, sha256 } of after.files) {
    if (hashes.get(path) !== sha256) {
      changed.push(path);
    }
    hashes.delete(path);
  }
  return [...changed, ...hashes.keys()];
}

/** The answer to a change that was made from a version that is no longer live. */
function describeConflict(
  live: TArtifactDetail['artifact'],
  baseVersion: number,
  versions: { base?: TArtifactVersion | null; live?: TArtifactVersion | null },
): ToolError {
  const { currentVersion } = live;
  const changed = versions.base && versions.live && changedPaths(versions.base, versions.live);
  return {
    code: 'version_conflict',
    live_version: currentVersion,
    ...(changed && { changed_paths: changed.slice(0, 50) }),
    message: `Version ${currentVersion} is live. Read it and redo your change on that content. Do not resend content based on version ${baseVersion}.`,
  };
}

/** Answers for a new artifact, which nobody but its owner can see yet. */
async function formatCreated(
  deps: ArtifactToolDeps,
  run: ArtifactToolRun,
  change: ArtifactChange,
  unchecked?: UncheckedFile[],
): Promise<string> {
  /** Only an artifact from an earlier attempt can have been shared by now. */
  const opened =
    change.replayed && (await deps.service.open(run.caller, change.artifact.artifactId, 'content'));
  const audience = opened && opened.ok ? opened.value.audience : 'owner';
  return formatWritten(deps, run, { change, audience, unchecked });
}

/** The service names a path twice the same way as two spellings of one path. */
const describe = ({ code, path, errors }: ArtifactFailed['error']): ToolError => ({
  code: code === 'duplicate_path' ? 'path_conflict' : code,
  ...(path !== undefined && { path }),
  ...(errors && describeBuildErrors(errors, MAX_BUILD_ERRORS)),
});

const FORBIDDEN: ToolError = {
  code: 'forbidden',
  message:
    'The person can view this artifact but not change it. Offer to make them a copy with create_artifact and copy_of.',
};

export const createArtifact = (
  deps: ArtifactToolDeps,
  run: ArtifactToolRun,
  { title, kind, description, entry, files, copy_of: source }: CreateArtifactArgs,
): Promise<string> => {
  const { service, checker, logger } = deps;
  const { caller, signal } = run;
  const call = { ...run.call, signal };
  return answer({ logger, signal }, true, async () => {
    if (source && !files) {
      const { artifact_id: id, version } = source;
      const copied = await service.copy(caller, id, { version, title }, call);
      return copied.ok
        ? formatCreated(deps, run, copied.value)
        : formatFailure(describe(copied.error));
    }
    if (source || !files) {
      return formatFailure({
        code: 'invalid_request',
        message: source
          ? 'Pass either files or copy_of, not both.'
          : 'Pass files, or copy_of to copy an artifact.',
      });
    }
    const refusal =
      findRepeated(files.map(({ path }) => path)) ??
      measure(
        caller,
        files.map(({ content }) => content),
      );
    if (refusal) {
      return formatFailure(refusal);
    }
    const { fileSize } = limitsOf(caller);
    const startMs = settingsOf(caller).tools.checkStartMs;
    const job = { files, edits: [], sources: new Map(), fileSize, isBuilt: kind === 'react' };
    const draft = await check(checker, job, { startMs, signal });
    if (!draft.ok) {
      return formatFailure(draft.error);
    }
    const created = await service.create(caller, { title, kind, description, entry, files }, call);
    if (!created.ok) {
      return formatFailure(describe(created.error));
    }
    return formatCreated(deps, run, created.value, draft.unchecked);
  });
};

export const updateArtifact = (
  deps: ArtifactToolDeps,
  run: ArtifactToolRun,
  args: UpdateArtifactArgs,
): Promise<string> => {
  const { service, checker, logger } = deps;
  const {
    caller,
    call: { key, origin },
    signal,
  } = run;
  return answer({ logger, signal }, true, async (known) => {
    const { artifact_id: id, base_version: baseVersion, title, entry, reason } = args;
    const { edits = [], files = [], remove = [] } = args;
    const edited = [...new Set(edits.map(({ path }) => path))];
    if (edits.length + files.length + remove.length === 0 && !title && !entry) {
      return formatFailure({ code: 'no_changes' });
    }
    const refusal =
      findRepeated(
        edited,
        files.map(({ path }) => path),
        remove,
      ) ??
      measure(caller, [
        ...files.map(({ content }) => content),
        ...edits.flatMap(({ old_text, new_text }) => [old_text, new_text]),
      ]);
    if (refusal) {
      return formatFailure(refusal);
    }

    const opened = await service.open(caller, id, 'edit', baseVersion);
    if (!opened.ok) {
      const { error } = opened;
      return formatFailure(error.code === 'forbidden' ? FORBIDDEN : describe(error));
    }
    const { artifact, version: base, audience, read } = opened.value;
    const live = artifact.currentVersion;
    known.liveVersion = live;

    const refuse = (error: ArtifactFailed['error']): string => {
      const { current } = error;
      if (error.code !== 'version_conflict' || !current) {
        return formatFailure(describe(error), live);
      }
      const versions = { base, live: current.version };
      const conflict = describeConflict(current.artifact, baseVersion, versions);
      return formatFailure(conflict, current.artifact.currentVersion);
    };

    if (baseVersion > live) {
      return formatFailure({ code: 'version_not_found' }, live);
    }
    const call = { key, signal, origin: { ...origin, ...(reason && { reason }) } };
    if (baseVersion < live || !base) {
      /**
       * Writes nothing, because an old version never becomes live again. It finds what this same
       * call published before, or the conflict.
       */
      const repeated = await service.publish(caller, id, { baseVersion, files: [] }, call);
      return repeated.ok
        ? formatWritten(deps, run, {
            change: repeated.value,
            audience,
            update: { previous_version: baseVersion },
          })
        : refuse(repeated.error);
    }
    if (audience !== (args.shared_with ?? 'owner')) {
      const isMissing = args.shared_with === undefined;
      return formatFailure(
        {
          code: isMissing ? 'audience_required' : 'audience_changed',
          shared_with: audience,
          ...(isMissing && {
            message: `This artifact is shared with ${audience}. Repeat the call with shared_with: "${audience}" if the change is meant for them.`,
          }),
        },
        live,
      );
    }

    const { fileSize } = limitsOf(caller);
    const startMs = settingsOf(caller).tools.checkStartMs;
    const loadSources = async (loadSignal: AbortSignal) => {
      const sources = new Map<string, string>();
      const binary = new Set<string>();
      for (const [path, content] of await read(edited, loadSignal)) {
        if (isUtf8(content)) {
          sources.set(path, content.toString('utf8'));
        } else {
          binary.add(path);
        }
      }
      return { sources, binary };
    };
    const draft = await check(
      checker,
      {
        files,
        edits,
        fileSize,
        sources: new Map(),
        isBuilt: artifact.kind === 'react',
        isLive: base.live !== undefined,
      },
      { startMs, signal, ...(edited.length && { loadSources }) },
    );
    if (!draft.ok) {
      return formatFailure(draft.error, live);
    }
    const published = await service.publish(
      caller,
      id,
      { baseVersion, files: draft.files, remove, entry, title },
      call,
    );
    if (!published.ok) {
      return refuse(published.error);
    }
    return formatWritten(deps, run, {
      change: published.value,
      audience,
      unchecked: draft.unchecked,
      update: {
        previous_version: baseVersion,
        changed: draft.files.map(({ path }) => path),
        removed: remove,
      },
    });
  });
};
