import type { LCToolRegistry } from '@librechat/agents';
import type { ArtifactService, ArtifactCaller, ArtifactCall } from '../service';
import type { ArtifactImporter, ImportScope } from '../import';
import type { MCPAgentTools } from '~/mcp/apps/scope';
import type { LiveService } from '../live/service';
import type { LiveSession } from '../live/servers';
import type { ToolOrigin } from '../live/approve';
import type { ArtifactChannel } from './display';
import type { DraftChecker } from '../checker';
import { getContentFilterError } from '~/middleware/contentFilter';
import { formatError, formatFailure } from './format';
import { getSafeErrorMetadata } from '~/utils/errors';

export interface ArtifactToolDeps {
  service: Pick<
    ArtifactService,
    'create' | 'copy' | 'publish' | 'open' | 'list' | 'findMade' | 'findReport' | 'findMarkup'
  >;
  checker: Pick<DraftChecker, 'run'>;
  importer: ArtifactImporter;
  logger: { error: (...args: unknown[]) => void };
  /** Where people open LibreChat, with its path. Without it results name no address. */
  appUrl?: string;
}

/** What a run needs to declare calls: the person it is for, and what its agent may use itself. */
export interface LiveAuthor {
  session: LiveSession;
  agent: MCPAgentTools;
  registry?: LCToolRegistry;
  origin?: ToolOrigin;
  review: LiveService['review'];
}

/** One tool call: always on behalf of the person in the chat, never of an agent's author. */
export interface ArtifactToolRun {
  caller: ArtifactCaller;
  call: ArtifactCall;
  signal?: AbortSignal;
  /** Only in a run that a client can follow. */
  channel?: ArtifactChannel;
  /** Only where live artifacts are on. */
  live?: LiveAuthor;
  /** Where files can be copied from. Without it there are none. */
  scope?: ImportScope;
}

const UNKNOWN_OUTCOME =
  'Something failed on the server. The change may have been saved. Read the artifact before you send it again.';

/**
 * Every tool answers with text. An outage answers without details, which go to the log. After one
 * a writer cannot know whether its change was stored, so it does not say that nothing was saved.
 * `run` notes the live version once the person may know it, for a refusal that is thrown.
 */
export async function answer(
  { logger, signal }: Pick<ArtifactToolDeps, 'logger'> & Pick<ArtifactToolRun, 'signal'>,
  writes: boolean,
  run: (known: { liveVersion?: number }) => Promise<string>,
): Promise<string> {
  const known: { liveVersion?: number } = {};
  try {
    return await run(known);
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    if (getContentFilterError(error)) {
      return writes
        ? formatFailure({ code: 'blocked_content' }, known.liveVersion)
        : formatError({ code: 'blocked_content' });
    }
    logger.error('[exhibit] Artifact tool failed', getSafeErrorMetadata(error));
    return formatError({ code: 'unavailable', ...(writes && { message: UNKNOWN_OUTCOME }) });
  }
}
