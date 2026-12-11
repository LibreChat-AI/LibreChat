import type { PrivateTextCipher } from '~/protection/private/crypto';
import { FileInputError } from './documentUrl';

export type ResponseFileCipherFactory = () => PrivateTextCipher;

export function requireResponseFileCipher(factory?: ResponseFileCipherFactory): PrivateTextCipher {
  try {
    if (factory) return factory();
    throw new Error();
  } catch {
    throw new FileInputError(
      'Stored file inputs require a configured deployment credential key. Use store:false for an unstored run.',
      503,
    );
  }
}
