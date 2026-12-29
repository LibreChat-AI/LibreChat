import type { OwnerText, OwnerTextFactory } from '~/protection/private/owner';
import { FileInputError } from './documentUrl';

export function requireFileText(userId: string, getOwnerText?: OwnerTextFactory): OwnerText {
  const text = getOwnerText?.(userId);
  if (text) return text;
  throw new FileInputError(
    'Stored file inputs require a configured deployment credential key. Use store:false for an unstored run.',
    503,
  );
}
