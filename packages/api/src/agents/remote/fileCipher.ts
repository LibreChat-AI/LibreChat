import { logger } from '@librechat/data-schemas';
import type { OwnerText, OwnerTextFactory, Seal } from '~/protection/private/owner';
import type { InputItem } from '../responses/types';
import { getSafeErrorMetadata } from '~/utils/errors';
import { FileInputError } from './documentUrl';

export function requireFileText(userId: string, getOwnerText?: OwnerTextFactory): OwnerText {
  const text = getOwnerText?.(userId);
  if (text) return text;
  throw new FileInputError(
    'Stored file inputs require a configured deployment credential key. Use store:false for an unstored run.',
    503,
  );
}

/** For files that are about to be stored. They are refused where the person's key cannot be had. */
export async function sealFiles(userId: string, getOwnerText?: OwnerTextFactory): Promise<Seal> {
  const text = requireFileText(userId, getOwnerText);
  try {
    return await text.sealer();
  } catch (error) {
    logger.warn(
      '[Responses API] The key for stored file inputs could not be had',
      getSafeErrorMetadata(error),
    );
    throw new FileInputError(
      'File inputs cannot be stored right now. Try again, or use store:false for an unstored run.',
      503,
    );
  }
}

/** Whether a request brings a file that is sealed where the request is stored. */
export const hasStoredFiles = (input: string | readonly InputItem[]): boolean =>
  Array.isArray(input) &&
  input.some((item) => {
    const parts =
      item.type === 'function_call_output' ? item.output : 'content' in item && item.content;
    return (
      Array.isArray(parts) &&
      parts.some(
        (part) =>
          part?.type === 'input_file' ||
          (part?.type === 'input_image' && typeof part.file_id === 'string'),
      )
    );
  });
