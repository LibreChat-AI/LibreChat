import axios from 'axios';
import { formatMessage } from '@librechat/agents';
import type { TurnDeliveryRouting, TurnFileConsumers } from 'librechat-data-provider';
import type { FileOwnerScope, IMongoFile } from '@librechat/data-schemas';
import type { MissingAttachmentHandler } from '~/files/encode/utils';
import type { DocumentRecipient } from '~/files/encode/document';
import type { WebMessageExtras } from '../responses/foreground';
import type { InternalMessage } from '../responses/service';
import type { StrategyFunctions } from '~/types/files';
import type { AdmittedFileSize } from './documents';
import type { PromptRow } from '../historyPrompt';
import type { ServerRequest } from '~/types/http';
import {
  encodeAndFormatAudios,
  encodeAndFormatImages,
  encodeAndFormatVideos,
  replayMessageAttachments,
  encodeAndFormatDocuments,
} from '~/files/encode';
import {
  collectFileIds,
  isModelBoundAttachmentFile,
  assertAgentAttachmentLimits,
  assertAgentAttachmentTopology,
} from '../attachments';
import { describeToolFiles, extractFileContext } from '~/files/context';
import { filterFilesByEndpointRuntimeConfig } from '~/files/filter';
import { applyTurnDelivery } from '../files/delivery';
import { addMessageExtras } from '../historyPrompt';
import { sortMessageFiles } from '../files/media';
import { countTokens } from '~/utils/tokenizer';
import { readTextPolicy } from '../policy';

/** The agent that answers, with what its setup settled about the files of earlier turns. */
export type WebHistoryAgent = DocumentRecipient & {
  provider?: string;
  resendFiles?: boolean;
  excludedFiles?: string[];
  imageDetail?: Parameters<typeof encodeAndFormatImages>[2]['imageDetail'];
  deliveryRouting?: TurnDeliveryRouting;
  fileConsumers?: TurnFileConsumers;
};

export interface WebHistoryHost {
  req: ServerRequest;
  principal: FileOwnerScope;
  primaryConfig: WebHistoryAgent;
  /** The agents that read the history. */
  recipients: DocumentRecipient[];
  getOwnedFileContents: (fileIds: string[], owner: FileOwnerScope) => Promise<IMongoFile[]>;
  getStrategyFunctions: (source: string) => StrategyFunctions;
}

function hasExtras({ files, quotes, trigger, pluginContext }: WebMessageExtras): boolean {
  return Boolean(files?.length || quotes?.length || trigger || pluginContext?.length);
}

/**
 * The files that each message sends again, and the names of those that only tools open. One
 * attached several times is sent with the first.
 */
async function readFiles(
  messages: readonly WebMessageExtras[],
  { req, principal, primaryConfig: agent, recipients, getOwnedFileContents }: WebHistoryHost,
  others: readonly AdmittedFileSize[],
): Promise<{ files: IMongoFile[][]; toolFiles: (string | undefined)[]; fileIds: string[] }> {
  const none = { files: [], toolFiles: [], fileIds: [] };
  if (agent.resendFiles === false) return none;
  const seen = new Set(agent.excludedFiles);
  const idsByMessage = messages.map(({ files }) =>
    (files ?? []).flatMap(({ file_id: id }) => {
      if (seen.has(id)) return [];
      seen.add(id);
      return [id];
    }),
  );
  const ids = idsByMessage.flat();
  if (!ids.length) return none;
  const stored = applyTurnDelivery(await getOwnedFileContents(ids, principal), {
    routing: agent.deliveryRouting,
    consumers: agent.fileConsumers,
  });
  const endpoint = agent.endpoint ?? agent.provider;
  const files = filterFilesByEndpointRuntimeConfig(req.config, {
    files: stored.filter(isModelBoundAttachmentFile),
    endpoint,
    skipTotalSizeLimit: true,
    preserveTextSources: true,
  });
  /** Every agent reading the history must accept the replayed files, and the files of API callers
   *  share the turn's size limit without earlier files consuming the count allowance. */
  if (files.length) {
    const readers = [
      agent,
      ...recipients.filter(
        (recipient) =>
          recipient !== agent && (recipient.provider != null || recipient.endpoint != null),
      ),
    ];
    const endpointsByAgentId = new Map(
      readers.map((recipient, index) => [
        String(index),
        { endpoint: recipient.endpoint ?? recipient.provider },
      ]),
    );
    assertAgentAttachmentTopology({
      req,
      endpoint,
      endpointsByAgentId,
      sharedAttachments: files,
      historicalFileIds: collectFileIds(files),
    });
    if (others.length) {
      for (const { endpoint: recipientEndpoint } of endpointsByAgentId.values()) {
        assertAgentAttachmentLimits({
          req,
          endpoint: recipientEndpoint,
          attachments: [...files, ...others],
          enforceAttachmentCount: false,
        });
      }
    }
  }
  const byId = new Map(files.map((file) => [file.file_id, file]));
  const storedById = new Map(stored.map((file) => [file.file_id, file]));
  return {
    files: idsByMessage.map((own) => own.flatMap((id) => byId.get(id) ?? [])),
    toolFiles: messages.map(({ files: own = [] }) =>
      describeToolFiles(own.map(({ file_id }) => storedById.get(file_id))),
    ),
    fileIds: [...storedById.keys()],
  };
}

/** Encodes the files of one message for the provider of the agent that answers. */
async function encodeMedia(
  files: IMongoFile[],
  { req, primaryConfig: agent, recipients, getStrategyFunctions }: WebHistoryHost,
  onMissingFile: MissingAttachmentHandler,
) {
  const { images, videos, audios, documents } = sortMessageFiles(files, {
    provider: agent.provider,
    routing: agent.deliveryRouting,
    consumers: agent.fileConsumers,
  });
  const params = {
    provider: agent.provider as Parameters<typeof encodeAndFormatDocuments>[2]['provider'],
    endpoint: agent.endpoint ?? undefined,
    recipients,
    onMissingFile,
  };
  const [image, document, video, audio] = await Promise.all([
    encodeAndFormatImages(
      req,
      images,
      {
        ...params,
        model: agent.model_parameters?.model ?? agent.model ?? undefined,
        vision: agent.vision,
        textOnly: agent.text_only ?? undefined,
        imageDetail: agent.imageDetail,
      },
      { getStrategyFunctions, httpClient: axios },
    ),
    encodeAndFormatDocuments(
      req,
      documents,
      {
        ...params,
        model: agent.model_parameters?.model ?? agent.model ?? undefined,
        useResponsesApi: agent.model_parameters?.useResponsesApi === true,
      },
      getStrategyFunctions,
    ),
    encodeAndFormatVideos(req, videos, params, getStrategyFunctions),
    encodeAndFormatAudios(req, audios, params, getStrategyFunctions),
  ]);
  return [...document.documents, ...video.videos, ...audio.audios, ...image.image_urls];
}

/**
 * Puts back into earlier messages of web chat what the model read with them there: their files,
 * quotes and events. Messages that came in through the API keep what `prepareStoredResponseFileTurn`
 * restored. `others` are the files of those and of the request itself, which count for the same size
 * limit. `files` are those that were sent again, for the checks on what reaches the model, `fileIds`
 * all that were found.
 */
export async function restoreWebMessages<T extends InternalMessage & WebMessageExtras>(
  messages: T[],
  host: WebHistoryHost,
  others: readonly AdmittedFileSize[] = [],
): Promise<{ messages: T[]; files: IMongoFile[]; fileIds: string[] }> {
  if (!messages.some(hasExtras)) return { messages, files: [], fileIds: [] };
  const { files, toolFiles, fileIds } = await readFiles(messages, host, others);
  const restored = await Promise.all(
    messages.map(async (row, i) => {
      if (!hasExtras(row)) return row;
      const own = files[i] ?? [];
      const context: { fileContext?: string } = {};
      let media: Awaited<ReturnType<typeof encodeMedia>> = [];
      if (own.length) {
        await replayMessageAttachments({
          message: context,
          addFileContext: async () => {
            context.fileContext = await extractFileContext({
              req: host.req,
              attachments: own,
              tokenCountFn: countTokens,
            });
          },
          processAttachments: async (onMissingFile) => {
            media = await encodeMedia(own, host, onMissingFile);
            return own;
          },
        });
      }
      const message = formatMessage({
        message: { role: row.role, content: row.content, documents: media },
      }) as PromptRow;
      const { config } = host.req;
      const extras = { ...row, ...context, toolFiles: toolFiles[i] };
      addMessageExtras(message, extras, row.files, readTextPolicy(config), config);
      return { ...row, content: message.content };
    }),
  );
  return { messages: restored, files: files.flat(), fileIds };
}
