import { Providers } from '@librechat/agents';
import {
  FileSources,
  isBedrockDocumentType,
  resolveTurnLLMDeliveryPath,
} from 'librechat-data-provider';
import type { TurnDeliveryRouting, TurnFileConsumers } from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import { isToolOwnedAttachment } from '../attachments';

type SortableFile = Pick<IMongoFile, 'type' | 'metadata' | 'llmDeliveryPath' | 'embedded'> &
  Partial<Pick<IMongoFile, 'source' | 'context' | 'text' | 'textFormat'>>;

export interface SortedMessageFiles<T> {
  images: T[];
  videos: T[];
  audios: T[];
  documents: T[];
  /** The files of the message that stay with it, images aside: their encoder names those it read. */
  kept: T[];
}

/** Sorts a message's files by the encoder that puts them into the prompt. */
export function sortMessageFiles<T extends SortableFile>(
  files: readonly T[],
  {
    provider,
    routing,
    consumers,
  }: {
    provider?: string | null;
    routing?: TurnDeliveryRouting;
    consumers?: TurnFileConsumers;
  },
): SortedMessageFiles<T> {
  const sorted: SortedMessageFiles<T> = {
    images: [],
    videos: [],
    audios: [],
    documents: [],
    kept: [],
  };
  const isBedrock = provider === Providers.BEDROCK;
  const keepAs = (kind: 'documents' | 'videos' | 'audios', file: T) => {
    sorted[kind].push(file);
    sorted.kept.push(file);
  };

  /* The stored path records what upload time inferred from the endpoint it saw, and this
   * turn may be running somewhere else: audio stored as `provider` under Google reaches
   * an encoder that emits nothing for OpenAI, delivering neither media nor text. An
   * explicit chooser decision is the user's and survives, and a record predating the
   * field keeps its legacy handling. */
  for (const file of files) {
    if ((file.source ?? FileSources.local) === FileSources.text) {
      sorted.kept.push(file);
      continue;
    }
    const path = resolveTurnLLMDeliveryPath(routing, file, consumers);
    if (path === 'text' || path === 'none') {
      sorted.kept.push(file);
      continue;
    }
    /* An explicit `provider` path is authoritative: lazy provisioning stamps
     * `embedded`/`codeEnvRef` on files that are still meant for the model, so the
     * legacy tool-provisioning exclusion only applies to records without one. */
    if (path !== 'provider' && isToolOwnedAttachment(file)) {
      sorted.kept.push(file);
      continue;
    }

    const supported = routing?.endpointConfig.supportedMimeTypes;
    if (file.type.startsWith('image/')) {
      sorted.images.push(file);
    } else if (file.type === 'application/pdf' || (isBedrock && isBedrockDocumentType(file.type))) {
      keepAs('documents', file);
    } else if (file.type.startsWith('video/')) {
      keepAs('videos', file);
    } else if (file.type.startsWith('audio/')) {
      keepAs('audios', file);
    } else if (file.type && supported && routing.fileConfig.checkType?.(file.type, supported)) {
      keepAs('documents', file);
    }
  }
  return sorted;
}
