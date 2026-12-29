import fs from 'fs';
import { logger } from '@librechat/data-schemas';
import type { AudioProcessingResult, AudioFileInfo, STTService, FileObject } from '~/types';
import type { TurnCaller } from '~/agents/scope';
import { getBlockedUninspectableFileField, UninspectableFileError } from '~/protection/files';
import { EmptyExtractedTextError } from './upload/errors';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { hasUsableExtractedText } from './extract';
import { getSafeErrorMetadata } from '~/utils';

/**
 * Processes audio files using Speech-to-Text (STT) service.
 * @returns A promise that resolves to an object containing text and bytes.
 */
export async function processAudioFile({
  req,
  file,
  sttService,
}: {
  req: TurnCaller;
  file: FileObject;
  sttService: STTService;
}): Promise<AudioProcessingResult> {
  const uninspectableField = getBlockedUninspectableFileField(req.config?.filters, ['transcript']);
  let text: string;
  try {
    const audioBuffer = await fs.promises.readFile(file.path);
    const audioFile: AudioFileInfo = {
      originalname: file.originalname,
      mimetype: file.mimetype,
      size: file.size,
    };

    const [provider, sttSchema, transport] = await sttService.getProviderSchema(req);
    text = await sttService.sttRequest(
      provider,
      sttSchema,
      { audioBuffer, audioFile, user: req.user },
      transport,
    );
  } catch (error) {
    if (error instanceof OpenIDReauthRequiredError) {
      throw error;
    }
    logger.error('Error processing audio file with STT:', getSafeErrorMetadata(error));
    if (uninspectableField != null) {
      throw new UninspectableFileError(uninspectableField);
    }
    throw new Error(`Failed to process audio file: ${(error as Error).message}`);
  }

  if (!hasUsableExtractedText(text)) {
    if (uninspectableField != null) {
      throw new UninspectableFileError(uninspectableField);
    }
    throw new EmptyExtractedTextError('STT service returned no readable text');
  }
  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}
