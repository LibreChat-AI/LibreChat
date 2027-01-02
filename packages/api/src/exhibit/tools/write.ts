import { isUtf8 } from 'node:buffer';
import type {
  TArtifactDetail,
  TArtifactEmbeds,
  TArtifactLive,
  TArtifactVersion,
} from 'librechat-data-provider';
import type { ArtifactAudience } from '@librechat/data-schemas';
import type {
  ArtifactCaller,
  ArtifactChange,
  ArtifactFailed,
  ArtifactOutcome,
  OpenArtifact,
} from '../service';
import type { CreateArtifactArgs, LiveArgs, UpdateArtifactArgs } from './schema';
import type { ArtifactToolDeps, ArtifactToolRun } from './run';
import type { CheckOptions, CheckerResult } from '../checker';
import type { DraftFile, UncheckedFile } from '../syntax';
import type { ImportedFile } from '../import/types';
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
import { isLiveOn, listCalls, findUnused, reviewCalls, declareCalls, describeUnused } from './live';
import { displayWaitOf, limitsOf, settingsOf } from '../service';
import { countCopies, copyFiles } from './copies';
import { refuseCalls } from '../live/explain';
import { declareEmbeds } from './embeds';
import { awaitDisplay } from './display';
import { artifactUrl } from './link';
import { answer } from './run';

const KB = 1024;
/** Files whose scripts the rules of a live page can refuse. */
const PAGE = /\.(?:html?|mjs)$/i;
/** Files whose syntax is checked when the call writes them. */
const CHECKED = /\.(?:html?|m?js|json|svg)$/i;

/** Of each kind of problem. Often one mistake causes all of them. */
const MAX_PROBLEMS = 5;
/** More than of problems: each has a line of its own, and all of them keep a change from being saved. */
const MAX_BUILD_ERRORS = 10;

interface Written {
  change: ArtifactChange;
  audience: ArtifactAudience;
  unchecked?: UncheckedFile[];
  /** What the call wrote, and how to get the rest. Left out where nothing new was written. */
  content?: { written: DraftFile[]; read?: OpenArtifact['read'] };
  /** Only for an update. */
  update?: { previous_version: number; changed?: string[]; removed?: string[] };
  /** Paths of files that were copied. */
  copied?: string[];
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
  { change, audience, unchecked = [], content, update, copied = [] }: Written,
): Promise<string> {
  const { artifact, version, replayed } = change;
  /** An artifact keeps its calls while live data is off. Nobody is told of them then. */
  const live = !artifact.records && isLiveOn(run.caller.config) ? version.live : undefined;
  const calls = live ? listCalls(live) : [];
  const [found, unused] = await Promise.all([
    awaitChange(deps, run, change),
    live && content ? findUnused(version, content.written, content.read, deps.logger) : [],
  ]);
  const problems = countProblems(found);
  const url = artifactUrl(deps.appUrl, artifact.artifactId, version.number);
  return JSON.stringify({
    artifact_id: artifact.artifactId,
    version: version.number,
    kind: artifact.kind,
    title: artifact.title,
    /** Near the start, which is what the chat gets of a long result. It marks the card. */
    ...(problems !== undefined && { problems }),
    /** On the card as well, so that the person sees what they publish. */
    ...(calls.length > 0 && { live: calls }),
    ...(artifact.records && { records: true }),
    ...(url && { url }),
    entry: version.entry,
    ...listFiles(describeFiles(version)),
    ...update,
    ...(copied.length > 0 && { copied }),
    shared_with: audience,
    ...(replayed && { replayed }),
    ...(unchecked.length > 0 && { unchecked }),
    ...(unused.length > 0 && { unused_calls: describeUnused(unused) }),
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
 * marked. Edits are applied by the same process, so without it there is nothing to save. The same
 * holds for old pages of a version that gets calls. What is built is checked by that, so only edits
 * need the process then.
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
  return hasNoVerdict && !options.loadSources
    ? {
        ok: true,
        files: job.files,
        unchecked: job.files.map(({ path }) => ({ path, reason: 'no_verdict' })),
      }
    : draft;
}

/**
 * Copied files stay as they are, so a mistake in one is not refused, only named as unchecked. But a
 * live page has to be one that can run, and like an old page it does not pass without a verdict.
 * `loadKept` brings the old pages that stay, which are known only when it is known what is copied.
 */
async function checkCopies(
  checker: ArtifactToolDeps['checker'],
  copies: readonly ImportedFile[],
  { isBuilt, isLive, fileSize }: Pick<DraftJob, 'isBuilt' | 'isLive' | 'fileSize'>,
  { loadKept, ...options }: CheckOptions & { loadKept?: CheckOptions['loadSources'] },
): Promise<CheckerResult> {
  if (isBuilt) {
    return { ok: true, files: [], unchecked: [] };
  }
  const pages = copies.filter(({ path }) => PAGE.test(path));
  if (isLive && (pages.length > 0 || loadKept)) {
    const sources = new Map(
      pages.map(({ path, content }) => [
        path,
        typeof content === 'string' ? content : content.toString('latin1'),
      ]),
    );
    const draft = await checker.run(
      { files: [], edits: [], sources, fileSize, isLive },
      {
        ...options,
        ...(loadKept && {
          loadSources: async (signal: AbortSignal) => {
            const kept = await loadKept(signal);
            return { ...kept, sources: new Map([...kept.sources, ...sources]) };
          },
        }),
      },
    );
    if (!draft.ok) {
      return draft;
    }
  }
  const unchecked = copies.flatMap(({ path }): UncheckedFile[] =>
    CHECKED.test(path) ? [{ path, reason: 'copied' }] : [],
  );
  return { ok: true, files: [], unchecked };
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

/** Undefined when the call says nothing about live data. Null takes all calls away. */
async function readLive(
  { live: author, signal }: ArtifactToolRun,
  given: LiveArgs | undefined,
  version: { kept?: TArtifactLive; artifactId?: string } = {},
): Promise<ArtifactOutcome<TArtifactLive | null | undefined>> {
  if (given === undefined) {
    return { ok: true, value: undefined };
  }
  if (given.length === 0) {
    return { ok: true, value: null };
  }
  return author
    ? declareCalls(author, given, version, signal)
    : { ok: false, error: { code: 'live_disabled' } };
}

const hasSome = (entries: object | undefined): boolean => Object.keys(entries ?? {}).length > 0;

/** A page is as strict as a live one if something inside it may read live data. */
const showsLive = (embeds: TArtifactEmbeds | undefined): boolean =>
  Object.values(embeds ?? {}).some(({ live }) => live === true);

/** Answers for a new artifact, which nobody but its owner can see yet. */
async function formatCreated(
  deps: ArtifactToolDeps,
  run: ArtifactToolRun,
  change: ArtifactChange,
  more: Pick<Written, 'unchecked' | 'content' | 'copied'> = {},
): Promise<string> {
  /** Only an artifact from an earlier attempt can have been shared by now. */
  const opened =
    change.replayed && (await deps.service.open(run.caller, change.artifact.artifactId, 'content'));
  const audience = opened && opened.ok ? opened.value.audience : 'owner';
  return formatWritten(deps, run, { change, audience, ...more });
}

/** The service names a path twice the same way as two spellings of one path. */
const describe = ({ code, path, errors }: ArtifactFailed['error']): ToolError => ({
  code: code === 'duplicate_path' ? 'path_conflict' : code,
  ...(path !== undefined && { path }),
  ...(errors && describeBuildErrors(errors, MAX_BUILD_ERRORS)),
});

/** Copied text counts as written where a page is searched for the calls that it makes. */
const textsOf = (copies: readonly ImportedFile[]): DraftFile[] =>
  copies.flatMap(({ path, content }) => (typeof content === 'string' ? [{ path, content }] : []));

const NO_LIVE_COPY =
  'Nothing was copied. The page reads live data, and you can only copy it if you have the tools for that yourself. The person can copy it with the button in the artifact panel.';

const FORBIDDEN: ToolError = {
  code: 'forbidden',
  message:
    'The person can view this artifact but not change it. Offer to make them a copy with create_artifact and copy_of.',
};

export const createArtifact = (
  deps: ArtifactToolDeps,
  run: ArtifactToolRun,
  {
    title,
    kind,
    description,
    entry,
    files: written,
    copy_of: source,
    records,
    live: given,
    embeds: shown,
    ...copies
  }: CreateArtifactArgs,
): Promise<string> => {
  const { service, checker, logger } = deps;
  const { caller, signal } = run;
  const call = { ...run.call, signal };
  return answer({ logger, signal }, true, async () => {
    if (records && (source || given || shown || (kind !== 'html' && kind !== 'react'))) {
      return formatFailure({
        code: 'invalid_request',
        message: 'Use records only for a new HTML or React page without live calls or embeds.',
      });
    }
    if (source && (given || shown)) {
      const message = given
        ? 'A copy has the calls of its source. Copy it first, then change live with update_artifact.'
        : 'A copy shows what its source shows. Copy it first, then change embeds with update_artifact.';
      return formatFailure({ code: 'invalid_request', message });
    }
    const copyCount = countCopies(copies);
    const files = written ?? (copyCount > 0 ? [] : undefined);
    if (source && !files) {
      const { artifact_id: id, version } = source;
      /** The calls of a copy are the agent's as much as any other that it declares. */
      const admit = async (live: TArtifactLive): Promise<ArtifactOutcome<TArtifactLive>> =>
        run.live ? reviewCalls(run.live, live, {}, signal) : refuseCalls([]);
      const copied = await service.copy(caller, id, { version, title }, call, admit);
      if (copied.ok) {
        return formatCreated(deps, run, copied.value);
      }
      const error = describe(copied.error);
      return formatFailure(
        error.code === 'invalid_live' ? { ...error, message: NO_LIVE_COPY } : error,
      );
    }
    if (source || !files) {
      return formatFailure({
        code: 'invalid_request',
        message: source
          ? 'Pass either files or copy_of, not both. Add files to the copy with update_artifact.'
          : 'Pass files, from_attachments, or copy_of to copy an artifact.',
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
    /** A call that is run again gives what it made, whatever has become of the files since. */
    const repeated = copyCount > 0 ? await service.findMade(caller, call) : undefined;
    if (repeated) {
      return repeated.ok
        ? formatCreated(deps, run, repeated.value)
        : formatFailure(describe(repeated.error));
    }
    const { fileSize } = limitsOf(caller);
    const startMs = settingsOf(caller).tools.checkStartMs;
    const [declared, places] = await Promise.all([
      readLive(run, given),
      declareEmbeds(service, run, shown),
    ]);
    if (!declared.ok) {
      return formatFailure(describe(declared.error));
    }
    if (!places.ok) {
      return formatFailure(describe(places.error));
    }
    const embeds = places.value;
    const live = declared.value ?? undefined;
    const job = {
      files,
      fileSize,
      edits: [],
      sources: new Map(),
      isBuilt: kind === 'react',
      isLive: records === true || live !== undefined || showsLive(embeds),
    };
    const draft = await check(checker, job, { startMs, signal });
    if (!draft.ok) {
      return formatFailure(draft.error);
    }
    const imported = await copyFiles(deps, run, copies);
    if (!imported.ok) {
      return formatFailure(imported.error);
    }
    const all = [...files, ...imported.files];
    const twice = findRepeated(all.map(({ path }) => path));
    if (twice) {
      return formatFailure(twice);
    }
    const checked = await checkCopies(checker, imported.files, job, { startMs, signal });
    if (!checked.ok) {
      return formatFailure(checked.error);
    }
    const input = { title, kind, description, entry, files: all, live, embeds, records };
    const created = await service.create(caller, input, call);
    if (!created.ok) {
      return formatFailure(describe(created.error));
    }
    return formatCreated(deps, run, created.value, {
      unchecked: [...draft.unchecked, ...checked.unchecked],
      copied: imported.files.map(({ path }) => path),
      content: { written: [...files, ...textsOf(imported.files)] },
    });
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
    const hasFiles = edits.length + files.length + remove.length + countCopies(args) > 0;
    if (!hasFiles && !title && !entry && !args.live && !args.embeds) {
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
    const current = artifact.currentVersion;
    known.liveVersion = current;

    const refuse = (error: ArtifactFailed['error']): string => {
      const { current: newer } = error;
      if (error.code !== 'version_conflict' || !newer) {
        return formatFailure(describe(error), current);
      }
      const versions = { base, live: newer.version };
      const conflict = describeConflict(newer.artifact, baseVersion, versions);
      return formatFailure(conflict, newer.artifact.currentVersion);
    };

    if (baseVersion > current) {
      return formatFailure({ code: 'version_not_found' }, current);
    }
    const call = { key, signal, origin: { ...origin, ...(reason && { reason }) } };
    if (baseVersion < current || !base) {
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
        current,
      );
    }
    const [declared, places] = await Promise.all([
      readLive(run, args.live, { kept: base.live, artifactId: id }),
      declareEmbeds(service, run, args.embeds),
    ]);
    if (!declared.ok) {
      return formatFailure(describe(declared.error), current);
    }
    if (!places.ok) {
      return formatFailure(describe(places.error), current);
    }
    const live = declared.value;
    const embeds = places.value;
    const hasCalls = live === undefined ? hasSome(base.live?.calls) : live !== null;
    const isLive = artifact.records === true || hasCalls || showsLive(embeds ?? base.embeds);
    const replaced = new Set([...edited, ...files.map(({ path }) => path), ...remove]);
    /** Pages that were saved before the artifact had calls, under looser rules. */
    const oldPages =
      isLive && !base.live
        ? base.files
            .map(({ path }) => path)
            .filter((path) => PAGE.test(path) && !replaced.has(path))
        : [];

    const { fileSize } = limitsOf(caller);
    const startMs = settingsOf(caller).tools.checkStartMs;
    const pages = countCopies(args) > 0 ? [] : oldPages;
    const loaderOf = (texts: string[], pages: string[]) => async (loadSignal: AbortSignal) => {
      const sources = new Map<string, string>();
      const binary = new Set<string>();
      for (const [path, content] of await read([...texts, ...pages], loadSignal)) {
        if (isUtf8(content)) {
          sources.set(path, content.toString('utf8'));
        } else if (pages.includes(path)) {
          /**
           * Only looked through for scripts, whose tags are the same in encodings that extend
           * ASCII. Those of a page in UTF-16 are not found. The browser runs none of them either way.
           */
          sources.set(path, content.toString('latin1'));
        } else {
          binary.add(path);
        }
      }
      return { sources, binary };
    };
    const job = {
      files,
      edits,
      fileSize,
      sources: new Map(),
      isBuilt: artifact.kind === 'react',
      isLive,
    };
    const draft = await check(checker, job, {
      startMs,
      signal,
      ...(edited.length + pages.length > 0 && { loadSources: loaderOf(edited, pages) }),
    });
    if (!draft.ok) {
      return formatFailure(draft.error, current);
    }
    const imported = await copyFiles(deps, run, args);
    if (!imported.ok) {
      return formatFailure(imported.error, current);
    }
    const copied = imported.files.map(({ path }) => path);
    const twice = findRepeated(copied, [...replaced]);
    if (twice) {
      return formatFailure(twice, current);
    }
    const kept = pages.length > 0 ? [] : oldPages.filter((path) => !copied.includes(path));
    const checked = await checkCopies(checker, imported.files, job, {
      startMs,
      signal,
      ...(kept.length > 0 && { loadKept: loaderOf([], kept) }),
    });
    if (!checked.ok) {
      return formatFailure(checked.error, current);
    }
    const published = await service.publish(
      caller,
      id,
      {
        baseVersion,
        files: [...draft.files, ...imported.files],
        remove,
        entry,
        title,
        live,
        embeds,
      },
      call,
    );
    if (!published.ok) {
      return refuse(published.error);
    }
    return formatWritten(deps, run, {
      change: published.value,
      audience,
      unchecked: [...draft.unchecked, ...checked.unchecked],
      copied,
      content: { written: [...draft.files, ...textsOf(imported.files)], read },
      update: {
        previous_version: baseVersion,
        changed: [...draft.files.map(({ path }) => path), ...copied],
        removed: remove,
      },
    });
  });
};
