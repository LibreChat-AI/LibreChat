import { ContentTypes, SteerEvents } from 'librechat-data-provider';
import type { TSteerAppliedEvent } from 'librechat-data-provider';
import type { FileRecord } from '@librechat/data-schemas';
import type { PdfImageLimitClient, PdfImageLimitJobTarget } from '~/files/encode/pages';
import type { GenerationJobManager } from '~/stream/GenerationJobManager';
import type { AgentAttachmentEndpointsByAgentId } from '../attachments';
import type { SteerQueueItem } from '~/stream/interfaces/IJobStore';
import type { SteerFileFetcher } from '../steering/request';
import type { SteerOffsetState } from '../steering/offset';
import type { SteerMediaClient } from '../steering/media';
import type { TurnCaller } from '../scope';
import type { createRun } from '../run';
import {
  isModelBoundAttachmentFile,
  admitSteerAttachmentHistory,
  assertAgentAttachmentTopology,
  rollbackSteerAttachmentHistory,
  collectHistoricalAttachmentIds,
} from '../attachments';
import {
  createSteerDrainHook,
  createSteerPreemptPoll,
  createSteerPreemptBoundaryHook,
  createSteerTerminalContinuationHook,
} from '../steering/runtime';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { recordPdfImageLimitNote } from '~/files/encode/pages';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { noteSkillLearningFiles } from '~/skills/learning';
import { buildSteerMedia } from '../steering/media';

type SteerPart = TSteerAppliedEvent['part'];
type History = ReturnType<typeof admitSteerAttachmentHistory>;
type Jobs = Pick<typeof GenerationJobManager, 'emitChunk'>;
/** The `steering` option of `createRun`. */
type SteerWiring = Parameters<typeof createRun>[0]['steering'];

/** A steer part that reached the content, where it sits. */
export interface AppliedSteer {
  index: number;
  part: SteerPart;
}

/** What a chat client holds that steering reads and writes during one turn. */
export interface SteerClient extends SteerMediaClient {
  options: {
    req?: TurnCaller;
    agent?: { endpoint?: string | null } | null;
    endpoint?: string | null;
    endpointType?: string | null;
  };
  jobCreatedAt?: number;
  responseMessageId?: string;
  conversationId?: string;
  /** The response's content; steering only appends, replaces and removes its own parts. */
  contentParts: Array<object | undefined>;
  steerOffsetState: SteerOffsetState;
  appliedSteerParts: Map<string, AppliedSteer>;
  admittedSteerAttachments: Map<string, FileRecord[]>;
  turnSteerAttachmentHistory?: History;
  turnHistoricalAttachmentIds?: ReadonlySet<string>;
  turnSharedAttachmentFiles?: FileRecord[];
  turnAggregateOnlyAttachmentFiles?: FileRecord[];
  turnScopedAttachmentsByAgentId?: Map<string, FileRecord[]>;
  turnAttachmentEndpointsByAgentId?: AgentAttachmentEndpointsByAgentId;
  attachmentMemoryContext?: { attachments?: FileRecord[] } | null;
  activityPhaseWiring?: { drop?: () => void } | null;
  assertTurnAttachmentLimits(shared: FileRecord[], scoped: FileRecord[]): void;
  applySteerPart(streamId: string, item: SteerQueueItem): Promise<void>;
  stripSteerAttachmentRefs(streamId: string, item: SteerQueueItem): Promise<void>;
  admitSteerAttachments(files: FileRecord[], steerId?: string): void;
  rollbackSteerAttachmentAdmission(steerId: string): void;
}

/** The `on_steer_applied` chunk for a part at `index`. */
function appliedEvent(
  client: Pick<SteerClient, 'responseMessageId' | 'conversationId'>,
  item: Pick<SteerQueueItem, 'steerId' | 'clientSteerId'>,
  { index, part }: AppliedSteer,
): { event: SteerEvents; data: TSteerAppliedEvent } {
  const data: TSteerAppliedEvent = {
    steerId: item.steerId,
    ...(item.clientSteerId && { clientSteerId: item.clientSteerId }),
    index,
    part,
    responseMessageId: client.responseMessageId,
    conversationId: client.conversationId,
  };
  return { event: SteerEvents.ON_STEER_APPLIED, data };
}

/** Checks a steer's files against the turn's limits, then counts them as the turn's own. */
export function admitSteerFiles(
  client: Pick<
    SteerClient,
    | 'options'
    | 'admittedSteerAttachments'
    | 'turnSteerAttachmentHistory'
    | 'turnHistoricalAttachmentIds'
    | 'turnSharedAttachmentFiles'
    | 'turnAggregateOnlyAttachmentFiles'
    | 'turnScopedAttachmentsByAgentId'
    | 'turnAttachmentEndpointsByAgentId'
    | 'attachmentMemoryContext'
    | 'assertTurnAttachmentLimits'
  >,
  files: FileRecord[],
  steerId?: string,
): void {
  const modelBoundFiles = files.filter(isModelBoundAttachmentFile);
  noteSkillLearningFiles(client.options.req, modelBoundFiles);
  assertModelBoundContent({
    onTraversalFailure: reportLocatorTraversalFailure,
    filters: client.options.req?.config?.filters,
    files: modelBoundFiles,
  });
  const historicalFileIds = collectHistoricalAttachmentIds(
    client.turnHistoricalAttachmentIds ?? [],
    modelBoundFiles,
  );
  const sharedAttachments = [...(client.turnSharedAttachmentFiles ?? []), ...modelBoundFiles];
  const scopedAttachmentsByAgentId = client.turnScopedAttachmentsByAgentId ?? new Map();
  assertAgentAttachmentTopology({
    sharedAttachments,
    historicalFileIds,
    scopedAttachmentsByAgentId,
    req: client.options.req,
    endpoint: client.options.agent?.endpoint ?? client.options.endpoint,
    endpointType: client.options.endpointType,
    endpointsByAgentId: client.turnAttachmentEndpointsByAgentId,
  });
  client.assertTurnAttachmentLimits(
    [...sharedAttachments, ...(client.turnAggregateOnlyAttachmentFiles ?? [])],
    [...scopedAttachmentsByAgentId.values()].flat(),
  );
  client.turnSteerAttachmentHistory = admitSteerAttachmentHistory({
    state: client.turnSteerAttachmentHistory,
    historicalFileIds: client.turnHistoricalAttachmentIds,
    attachments: modelBoundFiles,
  });
  client.turnHistoricalAttachmentIds = client.turnSteerAttachmentHistory.historicalFileIds;
  client.turnSharedAttachmentFiles = sharedAttachments;
  client.attachmentMemoryContext?.attachments?.push(...modelBoundFiles);
  if (steerId && modelBoundFiles.length > 0) {
    client.admittedSteerAttachments.set(steerId, modelBoundFiles);
  }
}

/**
 * Applies one drained steer to the turn: appends its part at the live content index, shifts later
 * SDK step indices past it, and emits `on_steer_applied`, whose chunk-log entry is the steer's
 * recovery record. Runs before the drain hook encodes the steer's media, so an abort during the
 * encode cannot lose it. When the durable emit fails, the part is taken back out and the error
 * rethrown, so the drain restores the claimed item instead of injecting a steer replay lacks.
 */
export async function applySteer(
  client: Pick<
    SteerClient,
    | 'contentParts'
    | 'steerOffsetState'
    | 'appliedSteerParts'
    | 'activityPhaseWiring'
    | 'jobCreatedAt'
    | 'responseMessageId'
    | 'conversationId'
  >,
  jobs: Jobs,
  streamId: string,
  item: SteerQueueItem,
): Promise<void> {
  const index = client.contentParts.length;
  const part: SteerPart = {
    type: ContentTypes.STEER,
    [ContentTypes.STEER]: item.text,
    steerId: item.steerId,
    ...(item.clientSteerId && { clientSteerId: item.clientSteerId }),
    createdAt: item.createdAt,
    ...(item.files?.length && { files: item.files }),
    /* Kept apart from the text, as `message.quotes` is, so replay merges them per turn. */
    ...(item.quotes?.length && { quotes: item.quotes }),
    ...(item.pluginContext?.length && { pluginContext: item.pluginContext }),
  };
  client.contentParts.push(part);
  client.steerOffsetState.offset += 1;
  try {
    await jobs.emitChunk(streamId, appliedEvent(client, item, { index, part }), {
      durable: true,
      expectedCreatedAt: client.jobCreatedAt,
      deliveredSteer: item,
    });
    client.appliedSteerParts.set(item.steerId, { index, part });
    /* Only a committed steer ends the current phase; a failed one is retried with it intact. */
    client.activityPhaseWiring?.drop?.();
  } catch (error) {
    if (client.contentParts[index] === part) {
      client.contentParts.splice(index, 1);
      client.steerOffsetState.offset -= 1;
    }
    client.appliedSteerParts.delete(item.steerId);
    throw error;
  }
}

/** After a steer's media fails: gives back its admitted files and re-emits its part without them. */
export async function stripSteerFiles(
  client: Pick<
    SteerClient,
    | 'contentParts'
    | 'appliedSteerParts'
    | 'jobCreatedAt'
    | 'responseMessageId'
    | 'conversationId'
    | 'rollbackSteerAttachmentAdmission'
  >,
  jobs: Jobs,
  streamId: string,
  item: Pick<SteerQueueItem, 'steerId' | 'clientSteerId'>,
): Promise<void> {
  client.rollbackSteerAttachmentAdmission(item.steerId);
  const applied = client.appliedSteerParts.get(item.steerId);
  if (!applied?.part?.files?.length) {
    return;
  }
  const part = { ...applied.part };
  delete part.files;
  client.contentParts[applied.index] = part;
  client.appliedSteerParts.set(item.steerId, { index: applied.index, part });
  await jobs.emitChunk(streamId, appliedEvent(client, item, { index: applied.index, part }), {
    durable: true,
    expectedCreatedAt: client.jobCreatedAt,
  });
}

/** Takes a steer's admitted files back out of the turn: the last occurrence of each. */
export function rollbackSteerFiles(
  client: Pick<
    SteerClient,
    | 'admittedSteerAttachments'
    | 'turnSteerAttachmentHistory'
    | 'turnHistoricalAttachmentIds'
    | 'turnSharedAttachmentFiles'
    | 'attachmentMemoryContext'
  >,
  steerId: string,
): void {
  const admitted = client.admittedSteerAttachments.get(steerId);
  client.admittedSteerAttachments.delete(steerId);
  if (!admitted?.length) {
    return;
  }
  const remove = (files: FileRecord[] | undefined) => {
    if (!Array.isArray(files)) {
      return;
    }
    for (let index = admitted.length - 1; index >= 0; index--) {
      const occurrence = files.lastIndexOf(admitted[index]);
      if (occurrence >= 0) {
        files.splice(occurrence, 1);
      }
    }
  };
  remove(client.turnSharedAttachmentFiles);
  remove(client.attachmentMemoryContext?.attachments);
  client.turnHistoricalAttachmentIds = rollbackSteerAttachmentHistory({
    state: client.turnSteerAttachmentHistory,
    historicalFileIds: client.turnHistoricalAttachmentIds,
    attachments: admitted,
  });
}

/** What the installed SDK supports; the host passes its probes in. */
export interface SteerSupport {
  steering: () => boolean;
  preempt: () => boolean;
  terminal: () => boolean;
}

/**
 * The `steering` fragment for `createRun`: the tool-batch drain hook, plus the preempt-boundary and
 * terminal twins where the SDK supports them, all built from the same closures so every boundary
 * injects the same shapes. `undefined` without a job to drain or SDK support for injection.
 */
export function wireSteering(
  client: Pick<
    SteerClient,
    | 'options'
    | 'jobCreatedAt'
    | 'applySteerPart'
    | 'stripSteerAttachmentRefs'
    | 'admitSteerAttachments'
    | 'admittedSteerAttachments'
  > &
    SteerMediaClient &
    PdfImageLimitClient,
  streamId: string | undefined,
  {
    support,
    getFiles,
    jobManager,
  }: {
    support: SteerSupport;
    getFiles: SteerFileFetcher;
    jobManager?: PdfImageLimitJobTarget['manager'];
  },
): SteerWiring {
  if (!streamId || !support.steering()) {
    return undefined;
  }
  const drainOptions = {
    streamId,
    jobCreatedAt: client.jobCreatedAt,
    applySteer: (item: SteerQueueItem) => client.applySteerPart(streamId, item),
    onMediaError: (item: SteerQueueItem) => client.stripSteerAttachmentRefs(streamId, item),
    buildMedia: async (item: SteerQueueItem) => {
      const media = await buildSteerMedia({
        client,
        user: client.options.req?.user,
        item,
        getFiles,
        assertFilesAllowed: (files) => client.admitSteerAttachments(files, item.steerId),
      });
      client.admittedSteerAttachments.delete(item.steerId);
      await recordPdfImageLimitNote(client, media?.content, {
        manager: jobManager,
        streamId,
        createdAt: client.jobCreatedAt,
      });
      return media;
    },
  };
  return {
    hook: createSteerDrainHook(drainOptions),
    ...(support.preempt() && {
      preemptHook: createSteerPreemptBoundaryHook(drainOptions),
      preemption: createSteerPreemptPoll(streamId, client.jobCreatedAt),
    }),
    ...(support.terminal() && {
      terminalHook: createSteerTerminalContinuationHook(drainOptions),
    }),
  };
}
