import type { ArtifactToolDeps, ArtifactToolRun } from './run';
import type { InspectArtifactArgs } from './schema';
import { describeDisplay, formatError } from './format';
import { displayWaitOf } from '../service';
import { awaitDisplay } from './display';
import { answer } from './run';

/** More than a writer's result has: this is asked for, and its size is bounded where it is stored. */
const MAX_PROBLEMS = 20;

/**
 * Tells how a version displayed for the person of this run, and only for them. Without a report
 * their client is asked, which may be displaying the version right now.
 */
export const inspectArtifact = (
  { service, logger }: Pick<ArtifactToolDeps, 'service' | 'logger'>,
  { caller, call, signal, channel }: ArtifactToolRun,
  { artifact_id: id, version: number }: InspectArtifactArgs,
): Promise<string> =>
  answer({ logger, signal }, false, async () => {
    const opened = await service.open(caller, id, 'content', number);
    if (!opened.ok) {
      return formatError({ code: opened.error.code });
    }
    const { artifact, version, audience } = opened.value;
    if (!version) {
      return formatError({ code: 'version_not_found', live_version: artifact.currentVersion });
    }
    const find = (ask: string) => service.findReport(caller, id, version.number, ask);
    const { report } = await find('');
    const wait = displayWaitOf(caller);
    const asks = report === null && wait > 0;
    const found = asks
      ? await awaitDisplay({
          find,
          wait,
          logger,
          signal,
          channel,
          artifact: {
            artifactId: id,
            inspect: true,
            kind: artifact.kind,
            title: artifact.title,
            version: version.number,
            tool_call_id: call.origin.toolCallId,
          },
        })
      : (report ?? undefined);
    return JSON.stringify({
      artifact_id: id,
      version: version.number,
      live_version: artifact.currentVersion,
      shared_with: audience,
      render: {
        ...describeDisplay(found, version.number, MAX_PROBLEMS),
        ...(typeof found === 'object' && { reported_at: found.updatedAt }),
      },
    });
  });
