import { isUtf8 } from 'node:buffer';
import { isArtifactCursor } from '@librechat/data-schemas';
import type { ReadArtifactArgs, ListArtifactsArgs } from './schema';
import type { ArtifactToolDeps, ArtifactToolRun } from './run';
import {
  describeFiles,
  CONTENT_NOTICE,
  frameContent,
  formatError,
  readWindow,
  listFiles,
} from './format';
import { areEmbedsOn, describeEmbeds } from './embeds';
import { contentTypeOf } from '../origin/policy';
import { describeCalls, isLiveOn } from './live';
import { describeMarkup } from '../markup';
import { settingsOf } from '../service';
import { artifactUrl } from './link';
import { answer } from './run';

const KB = 1024;
const PAGE_SIZE = 20;
/**
 * An empty list is easily taken for an artifact that does not exist. The person may mean one from
 * another chat, and a copy of a chat mentions artifacts that remember the chat they were made in.
 */
const NONE_HERE_HINT =
  'No more were made in this chat, but the artifact may belong to another one, for example if this chat is a copy. If you have its id, read it. Otherwise look for it with scope mine or shared.';
/** The person's notes are in their message, so there is something to go by. */
const NO_MARKUP_HINT =
  'This drawing is not kept any more, or is not one on this artifact. Work from the notes in the message. If they do not say what is meant, ask the person to mark it again.';
/** An entry file up to this size comes with the details, which saves a second call. */
const SMALL_ENTRY_BYTES = 32 * KB;

type ReadDeps = Pick<ArtifactToolDeps, 'service' | 'logger' | 'appUrl'>;

/** For results without file text: titles and paths were written by somebody else, too. */
const formatData = (data: Readonly<Record<string, unknown>>): string =>
  JSON.stringify({ ...data, trust: 'untrusted', notice: CONTENT_NOTICE });

export const readArtifact = (
  { service, logger, appUrl }: ReadDeps,
  { caller, signal }: Omit<ArtifactToolRun, 'call'>,
  { artifact_id: id, version: number, path: requested, offset, limit, markup }: ReadArtifactArgs,
): Promise<string> =>
  answer({ logger, signal }, false, async () => {
    /** First, because it says which version was open. It finds only what this person has drawn. */
    const drawing = markup === undefined ? null : await service.findMarkup(caller, id, markup);
    const opened = await service.open(caller, id, 'content', number ?? drawing?.number);
    if (!opened.ok) {
      return formatError({ code: opened.error.code });
    }
    const { artifact, version, audience, read } = opened.value;
    if (!version) {
      return formatError({ code: 'version_not_found', live_version: artifact.currentVersion });
    }
    const url = artifactUrl(appUrl, artifact.artifactId, version.number);
    const details = {
      artifact_id: artifact.artifactId,
      version: version.number,
      live_version: artifact.currentVersion,
      kind: artifact.kind,
      title: artifact.title,
      ...(url && { url }),
      ...(artifact.description && { description: artifact.description }),
      shared_with: audience,
      entry: version.entry,
      ...(artifact.records && { records: true }),
      ...(!artifact.records &&
        version.live &&
        isLiveOn(caller.config) && { live: describeCalls(version.live) }),
      ...(version.embeds &&
        areEmbedsOn(caller.config) && { embeds: describeEmbeds(version.embeds) }),
      ...(markup !== undefined && {
        markup: drawing ? describeMarkup(drawing) : { id: markup, missing: NO_MARKUP_HINT },
      }),
      ...listFiles(describeFiles(version)),
    };
    const path = requested ?? version.entry;
    const file = version.files.find((entry) => entry.path === path);
    if (!file) {
      return formatError({ code: 'file_not_found', path });
    }
    if (requested === undefined && file.size > SMALL_ENTRY_BYTES) {
      return formatData(details);
    }
    const content = (await read([path])).get(path);
    if (!content) {
      return formatError({ code: 'file_not_found', path });
    }
    if (!isUtf8(content)) {
      const type = contentTypeOf(path);
      return formatData({ ...details, path, binary: true, size: file.size, type });
    }
    const maxBytes = settingsOf(caller).tools.readLimit * KB;
    const { text, ...window } = readWindow(content.toString('utf8'), { offset, limit, maxBytes });
    return frameContent({ ...details, path, ...window }, text);
  });

export const listArtifacts = (
  { service, logger }: ReadDeps,
  { caller, call, signal }: ArtifactToolRun,
  { scope, query, cursor }: ListArtifactsArgs,
): Promise<string> =>
  answer({ logger, signal }, false, async () => {
    if (cursor !== undefined && !isArtifactCursor(cursor)) {
      return formatError({ code: 'invalid_cursor' });
    }
    const { conversationId } = call.origin;
    const inConversation = scope === 'conversation';
    const page =
      inConversation && !conversationId
        ? { data: [], nextCursor: null }
        : await service.list(caller, {
            scope: scope === 'conversation' ? 'all' : scope,
            ...(inConversation && { conversationId }),
            archived: false,
            limit: PAGE_SIZE,
            query,
            cursor,
          });
    return formatData({
      artifacts: page.data.map((artifact) => ({
        artifact_id: artifact.artifactId,
        title: artifact.title,
        kind: artifact.kind,
        version: artifact.currentVersion,
        updated_at: artifact.updatedAt,
        ...(artifact.author === caller.user.id && { mine: true }),
      })),
      next_cursor: page.nextCursor,
      ...(inConversation && page.data.length === 0 && { hint: NONE_HERE_HINT }),
    });
  });
